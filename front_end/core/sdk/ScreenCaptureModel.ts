// Copyright 2017 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import type * as ProtocolProxyApi from '../../generated/protocol-proxy-api.js';
import type * as Protocol from '../../generated/protocol.js';

import {type H264Failure, type H264Options, H264Screencast} from './H264Screencast.js';
import {OverlayModel} from './OverlayModel.js';
import {SDKModel} from './SDKModel.js';
import {Capability, type Target} from './Target.js';

export const enum ScreenshotMode {
  FROM_VIEWPORT = 'fromViewport',
  FROM_CLIP = 'fromClip',
  FULLPAGE = 'fullpage',
}

// This structure holds a specific `startScreencast` request's parameters
// and its callbacks so that they can be re-started if needed.
interface PageScreencast {
  request: Protocol.Page.StartScreencastRequest;
  onFrame: ScreencastFrameCallback;
}

interface ViewerScreencast {
  video: ViewerScreencastOptions;
  recovery: 'ready'|'retried'|'failed';
}

type ScreencastOperation = (PageScreencast|ViewerScreencast)&{
  id: number,
  onVisibilityChanged: (visible: boolean) => void,
};

type ScreencastFrameCallback = (data: Protocol.binary, metadata: Protocol.Page.ScreencastFrameMetadata) => void;

export type PreviewFailure = Exclude<H264Failure, 'retryable'>;

export interface ViewerScreencastOptions extends Omit<H264Options, 'onFailure'> {
  signal: AbortSignal;
  onRecovering: () => void;
  onUnavailable: (reason: PreviewFailure) => void;
}

// Manages concurrent screencast requests by queuing and prioritizing.
//
// When startScreencast is invoked:
//   - If a screencast is currently active, the existing screencast's parameters and callbacks are
//     saved in the #screencastOperations array.
//   - The active screencast is then stopped.
//   - A new screencast is initiated using the parameters and callbacks from the current startScreencast call.
//
// When stopScreencast is invoked:
//   - The currently active screencast is stopped.
//   - The #screencastOperations is checked for interrupted screencast operations.
//   - If any operations are found, the latest one is started
//     using its saved parameters and callbacks.
//
// This ensures that:
//   - Only one screencast is active at a time.
//   - Interrupted screencasts are resumed after the current screencast is stopped.
// This ensures animation previews, which use screencasting, don't disrupt ongoing remote debugging sessions. Without this mechanism, stopping a preview screencast would terminate the debugging screencast, freezing the ScreencastView.
export class ScreenCaptureModel extends SDKModel<void> implements ProtocolProxyApi.PageDispatcher {
  readonly #agent: ProtocolProxyApi.PageApi;
  #nextScreencastOperationId = 1;
  #screencastOperations: ScreencastOperation[] = [];
  #screencastTransition: Promise<unknown> = Promise.resolve();
  #h264?: H264Screencast;
  #pageScreencastActive = false;
  #disposed = false;
  constructor(target: Target) {
    super(target);
    this.#agent = target.pageAgent();
    target.registerPageDispatcher(this);
  }

  async startScreencast(
      format: Protocol.Page.StartScreencastRequestFormat, quality: number, maxWidth: number|undefined,
      maxHeight: number|undefined, everyNthFrame: number|undefined, onFrame: ScreencastFrameCallback,
      onVisibilityChanged: (visible: boolean) => void): Promise<number> {
    return await this.#enqueueStart({
      id: this.#nextScreencastOperationId++,
      request: {format, quality, maxWidth, maxHeight, everyNthFrame},
      onFrame,
      onVisibilityChanged,
    });
  }

  async startH264Screencast(video: ViewerScreencastOptions, onVisibilityChanged: (visible: boolean) => void):
      Promise<number> {
    return await this.#enqueueStart({id: this.#nextScreencastOperationId++, video, onVisibilityChanged, recovery: 'ready'});
  }

  async #enqueueStart(operation: ScreencastOperation): Promise<number> {
    return await this.#queueScreencastTransition(async () => {
      if (this.#disposed || ('video' in operation && operation.video.signal.aborted)) {
        return operation.id;
      }
      await this.#stopActiveScreencast();
      this.#screencastOperations.push(operation);
      await this.#startOperation(operation);
      return operation.id;
    });
  }

  stopScreencast(id: number): void {
    const active = this.#screencastOperations.at(-1);
    if (!active) {
      throw new Error('There is no screencast operation to stop.');
    }
    if (id !== active.id) {
      throw new Error('Trying to stop a screencast operation that is not being served right now.');
    }
    this.#enqueueStop(id);
  }

  stopH264Screencast(id: number): void {
    // A hidden or superseded tab can finish starting after another operation took over.
    this.#enqueueStop(id);
  }

  #enqueueStop(id: number): void {
    void this.#queueScreencastTransition(async () => {
      const index = this.#screencastOperations.findIndex(operation => operation.id === id);
      if (index < 0) {
        return;
      }
      const wasActive = index === this.#screencastOperations.length - 1;
      this.#screencastOperations.splice(index, 1);
      if (wasActive) {
        await this.#stopActiveScreencast();
        const next = this.#screencastOperations.at(-1);
        if (next) {
          await this.#startOperation(next);
        }
      }
    });
  }

  #queueScreencastTransition<T>(transition: () => Promise<T>): Promise<T> {
    const pending = this.#screencastTransition.then(transition);
    // Keep subsequent operations runnable even when one fails.
    this.#screencastTransition = pending.catch(() => {});
    return pending;
  }

  async #stopActiveScreencast(): Promise<void> {
    const h264 = this.#h264;
    this.#h264 = undefined;
    if (h264) {
      await h264.stop();
    } else if (this.#pageScreencastActive) {
      this.#pageScreencastActive = false;
      await this.#agent.invoke_stopScreencast();
    }
  }

  async #startOperation(operation: ScreencastOperation): Promise<void> {
    if (this.#disposed) {
      return;
    }
    if ('request' in operation) {
      this.#pageScreencastActive = true;
      void this.#agent.invoke_startScreencast(operation.request);
      return;
    }
    const {video} = operation;
    if (video.signal.aborted || operation.recovery === 'failed') {
      return;
    }
    const target = this.target();
    const router = target.router();
    if (!router) {
      operation.recovery = 'failed';
      video.onUnavailable('unavailable');
      return;
    }

    const stream = new H264Screencast({
      command: (method, params) => router.sendScreencastCommand(target.sessionId, method, params),
      subscribe: (onFrame, onStopped, onClose, onInvalidPacket) =>
          router.listenForLexmountScreencast(target.sessionId, {onFrame, onStopped, onClose, onInvalidPacket}),
    }, {
      ...video,
      onFailure: reason => {
        void this.#queueScreencastTransition(() => this.#handleViewerFailure(operation, stream, reason));
      },
    });
    this.#h264 = stream;
    let failure: H264Failure|void;
    try {
      failure = await stream.start(video.signal);
    } catch {
      failure = 'retryable';
    }
    if (failure) {
      await this.#handleViewerFailure(operation, stream, failure);
    }
  }

  async #handleViewerFailure(
      operation: ScreencastOperation&ViewerScreencast, stream: H264Screencast, reason: H264Failure): Promise<void> {
    if (this.#h264 !== stream) {
      return;
    }
    this.#h264 = undefined;
    const {video} = operation;
    if (stream.hasPlayedStably) {
      operation.recovery = 'ready';
    }
    const retry = reason === 'retryable' && operation.recovery === 'ready';
    operation.recovery = retry ? 'retried' : 'failed';
    if (!video.signal.aborted) {
      if (retry) {
        video.onRecovering();
      } else {
        video.onUnavailable(reason === 'retryable' ? 'unavailable' : reason);
      }
    }
    try {
      await stream.stop();
    } catch {
      // The old stream could still be running. Avoid starting a second stream on top of it.
      operation.recovery = 'failed';
      if (retry && !video.signal.aborted) {
        video.onUnavailable('unavailable');
      }
      return;
    }
    if (retry && !this.#disposed && !video.signal.aborted && this.#screencastOperations.at(-1) === operation) {
      await this.#startOperation(operation);
    }
  }

  override dispose(): void {
    this.#disposed = true;
    this.#screencastOperations = [];
    this.#h264?.dispose();
    this.#h264 = undefined;
    this.#pageScreencastActive = false;
  }

  async captureScreenshot(
      format: Protocol.Page.CaptureScreenshotRequestFormat, quality: number, mode: ScreenshotMode,
      clip?: Protocol.Page.Viewport): Promise<string|null> {
    const properties: Protocol.Page.CaptureScreenshotRequest = {
      format,
      quality,
      fromSurface: true,
    };
    switch (mode) {
      case ScreenshotMode.FROM_CLIP:
        properties.captureBeyondViewport = true;
        properties.clip = clip;
        break;
      case ScreenshotMode.FULLPAGE:
        properties.captureBeyondViewport = true;
        break;
      case ScreenshotMode.FROM_VIEWPORT:
        properties.captureBeyondViewport = false;
        break;
      default:
        throw new Error('Unexpected or unspecified screnshotMode');
    }

    await OverlayModel.muteHighlight();
    const result = await this.#agent.invoke_captureScreenshot(properties);
    await OverlayModel.unmuteHighlight();
    return result.data;
  }

  screencastFrame({data, metadata, sessionId}: Protocol.Page.ScreencastFrameEvent): void {
    void this.#agent.invoke_screencastFrameAck({sessionId});

    const currentRequest = this.#screencastOperations.at(-1);
    if (currentRequest && 'onFrame' in currentRequest && this.#pageScreencastActive) {
      currentRequest.onFrame(data, metadata);
    }
  }

  screencastVisibilityChanged({visible}: Protocol.Page.ScreencastVisibilityChangedEvent): void {
    const currentRequest = this.#screencastOperations.at(-1);
    if (currentRequest) {
      currentRequest.onVisibilityChanged(visible);
    }
  }

  backForwardCacheNotUsed(_params: Protocol.Page.BackForwardCacheNotUsedEvent): void {
  }

  domContentEventFired(_params: Protocol.Page.DomContentEventFiredEvent): void {
  }

  loadEventFired(_params: Protocol.Page.LoadEventFiredEvent): void {
  }

  lifecycleEvent(_params: Protocol.Page.LifecycleEventEvent): void {
  }

  navigatedWithinDocument(_params: Protocol.Page.NavigatedWithinDocumentEvent): void {
  }

  frameAttached(_params: Protocol.Page.FrameAttachedEvent): void {
  }

  frameNavigated(_params: Protocol.Page.FrameNavigatedEvent): void {
  }

  documentOpened(_params: Protocol.Page.DocumentOpenedEvent): void {
  }

  frameDetached(_params: Protocol.Page.FrameDetachedEvent): void {
  }

  frameStartedLoading(_params: Protocol.Page.FrameStartedLoadingEvent): void {
  }

  frameStoppedLoading(_params: Protocol.Page.FrameStoppedLoadingEvent): void {
  }

  frameRequestedNavigation(_params: Protocol.Page.FrameRequestedNavigationEvent): void {
  }

  frameStartedNavigating(_params: Protocol.Page.FrameStartedNavigatingEvent): void {
  }

  frameSubtreeWillBeDetached(_params: Protocol.Page.FrameSubtreeWillBeDetachedEvent): void {
  }

  frameScheduledNavigation(_params: Protocol.Page.FrameScheduledNavigationEvent): void {
  }

  frameClearedScheduledNavigation(_params: Protocol.Page.FrameClearedScheduledNavigationEvent): void {
  }

  frameResized(): void {
  }

  javascriptDialogOpening(_params: Protocol.Page.JavascriptDialogOpeningEvent): void {
  }

  javascriptDialogClosed(_params: Protocol.Page.JavascriptDialogClosedEvent): void {
  }

  interstitialShown(): void {
  }

  interstitialHidden(): void {
  }

  windowOpen(_params: Protocol.Page.WindowOpenEvent): void {
  }

  fileChooserOpened(_params: Protocol.Page.FileChooserOpenedEvent): void {
  }

  compilationCacheProduced(_params: Protocol.Page.CompilationCacheProducedEvent): void {
  }

  downloadWillBegin(_params: Protocol.Page.DownloadWillBeginEvent): void {
  }

  downloadProgress(): void {
  }

  prefetchStatusUpdated(_params: Protocol.Preload.PrefetchStatusUpdatedEvent): void {
  }

  prerenderStatusUpdated(_params: Protocol.Preload.PrerenderStatusUpdatedEvent): void {
  }
}

SDKModel.register(ScreenCaptureModel, {capabilities: Capability.SCREEN_CAPTURE, autostart: false});
