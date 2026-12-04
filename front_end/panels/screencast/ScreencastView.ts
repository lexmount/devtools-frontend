// Copyright 2013 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

/* eslint-disable rulesdir/no-imperative-dom-api */

import * as Common from '../../core/common/common.js';
import * as Host from '../../core/host/host.js';
import * as i18n from '../../core/i18n/i18n.js';
import type * as Platform from '../../core/platform/platform.js';
import * as SDK from '../../core/sdk/sdk.js';
import * as Protocol from '../../generated/protocol.js';
import * as IconButton from '../../ui/components/icon_button/icon_button.js';
import * as UI from '../../ui/legacy/legacy.js';

import {InputModel} from './InputModel.js';
import screencastViewStyles from './screencastView.css.js';

const UIStrings = {
  /**
   * @description Accessible alt text for the screencast canvas rendering of the debug target webpage
   */
  screencastViewOfDebugTarget: 'Screencast view of debug target',
  /** @description Message when the remote H.264 preview cannot be displayed. */
  previewUnavailable: 'Live preview unavailable',
  /** @description Status while retrying the H.264 live preview. */
  previewRecovering: 'Restoring live preview…',
  /** @description The local browser cannot decode H.264 video. */
  previewDecoderUnavailable: 'Use a browser that supports H.264 decoding to view the live preview.',
  /** @description The remote browser cannot capture H.264 video. */
  previewBrowserUnavailable: 'The remote browser does not support H.264 live preview.',
  /** @description The remote gateway cannot deliver H.264 video. */
  previewGatewayUnavailable: 'This session environment does not support H.264 live preview.',
  /** @description Button to start the live preview again. */
  retryPreview: 'Retry',
  /**
   * @description Glass pane element text content in Screencast View of the Remote Devices tab when toggling screencast
   */
  theTabIsInactive: 'The tab is inactive',
  /**
   * @description Glass pane element text content in Screencast View of the Remote Devices tab when toggling screencast
   */
  profilingInProgress: 'Profiling in progress',
  /**
   * @description Accessible text for the screencast back button
   */
  back: 'back',
  /**
   * @description Accessible text for the screencast forward button
   */
  forward: 'forward',
  /**
   * @description Accessible text for the screencast reload button
   */
  reload: 'reload',
  /**
   * @description Accessible text for the address bar in screencast view
   */
  addressBar: 'Address bar',
  /**
   * @description Accessible text for the touch emulation button.
   */
  touchInput: 'Use touch',
  /**
   * @description Accessible text for the mouse emulation button.
   */
  mouseInput: 'Use mouse',
} as const;
const str_ = i18n.i18n.registerUIStrings('panels/screencast/ScreencastView.ts', UIStrings);
const i18nString = i18n.i18n.getLocalizedString.bind(undefined, str_);

interface Point {
  x: number;
  y: number;
}

export class ScreencastView extends UI.Widget.VBox implements SDK.OverlayModel.Highlighter {
  private readonly screenCaptureModel: SDK.ScreenCaptureModel.ScreenCaptureModel;
  private domModel: SDK.DOMModel.DOMModel|null;
  private readonly overlayModel: SDK.OverlayModel.OverlayModel|null;
  private resourceTreeModel: SDK.ResourceTreeModel.ResourceTreeModel|null;
  private networkManager: SDK.NetworkManager.NetworkManager|null;
  private readonly inputModel: InputModel|null;
  private shortcuts: Record<number, (arg0?: Event|undefined) => boolean>;
  private scrollOffsetX: number;
  private scrollOffsetY: number;
  private screenZoom: number;
  private screenOffsetTop: number;
  private pageScaleFactor: number;
  #statusElement!: HTMLElement;
  #statusMessage!: HTMLElement;
  #retryButton!: HTMLElement;
  private viewportElement!: HTMLElement;
  private glassPaneElement!: HTMLElement;
  private canvasElement!: HTMLCanvasElement;
  private titleElement!: HTMLElement;
  private context!: CanvasRenderingContext2D;
  private imageZoom: number;
  private tagNameElement!: HTMLElement;
  private attributeElement!: HTMLElement;
  private nodeWidthElement!: HTMLElement;
  private nodeHeightElement!: HTMLElement;
  private model!: Protocol.DOM.BoxModel|null;
  private highlightConfig!: Protocol.Overlay.HighlightConfig|null;
  private navigationUrl!: HTMLInputElement;
  private navigationBack!: HTMLButtonElement;
  private navigationForward!: HTMLButtonElement;
  private canvasContainerElement?: HTMLElement;
  private checkerboardPattern?: CanvasPattern|null;
  private targetInactive?: boolean;
  private deferredCasting?: number;
  private highlightNode?: SDK.DOMModel.DOMNode|null;
  private config?: Protocol.Overlay.HighlightConfig|null;
  private node?: SDK.DOMModel.DOMNode|null;
  private inspectModeConfig?: Protocol.Overlay.HighlightConfig|null;
  private navigationBar?: HTMLElement;
  private navigationReload?: HTMLElement;
  private navigationProgressBar?: ProgressTracker;
  private touchInputToggle?: HTMLButtonElement;
  private mouseInputToggle?: HTMLButtonElement;
  private touchInputToggleIcon?: IconButton.Icon.Icon;
  private mouseInputToggleIcon?: IconButton.Icon.Icon;
  private historyIndex?: number;
  private historyEntries?: Protocol.Page.NavigationEntry[];
  private isCasting = false;
  private screencastOperationId?: number;
  #castAttempt?: AbortController;
  #selected = true;
  #failure?: SDK.ScreenCaptureModel.PreviewFailure;
  #videoFrame?: VideoFrame;
  #videoMetadata?: Protocol.Page.ScreencastFrameMetadata;
  #drawn = 0;
  #firstDraw = 0;
  #lastDraw = 0;
  #longestDrawGap = 0;
  constructor(screenCaptureModel: SDK.ScreenCaptureModel.ScreenCaptureModel) {
    super();
    this.registerRequiredCSS(screencastViewStyles);
    this.screenCaptureModel = screenCaptureModel;
    this.domModel = screenCaptureModel.target().model(SDK.DOMModel.DOMModel);
    this.overlayModel = screenCaptureModel.target().model(SDK.OverlayModel.OverlayModel);
    this.resourceTreeModel = screenCaptureModel.target().model(SDK.ResourceTreeModel.ResourceTreeModel);
    this.networkManager = screenCaptureModel.target().model(SDK.NetworkManager.NetworkManager);
    this.inputModel = screenCaptureModel.target().model(InputModel);

    this.setMinimumSize(150, 150);

    this.shortcuts = {};
    this.scrollOffsetX = 0;
    this.scrollOffsetY = 0;
    this.screenZoom = 1;
    this.screenOffsetTop = 0;
    this.pageScaleFactor = 1;
    this.imageZoom = 1;
  }

  initialize(): void {
    this.element.classList.add('screencast');

    this.createNavigationBar();
    this.#statusElement = this.element.createChild('div', 'screencast-unavailable hidden');
    this.#statusMessage = this.#statusElement.createChild('span');
    this.#statusMessage.setAttribute('role', 'status');
    this.#retryButton = this.#statusElement.appendChild(UI.UIUtils.createTextButton(i18nString(UIStrings.retryPreview), () => {
      this.#failure = undefined;
      this.stopCasting();
      void this.startCasting();
      this.#showPreviewStatus('recovering');
    }));
    this.viewportElement = this.element.createChild('div', 'screencast-viewport hidden');
    this.canvasContainerElement = this.viewportElement.createChild('div', 'screencast-canvas-container');
    this.glassPaneElement = this.canvasContainerElement.createChild('div', 'screencast-glasspane fill hidden');
    this.canvasElement = this.canvasContainerElement.createChild('canvas');
    UI.ARIAUtils.setLabel(this.canvasElement, i18nString(UIStrings.screencastViewOfDebugTarget));
    this.canvasElement.tabIndex = 0;
    this.canvasElement.addEventListener('mousedown', this.handleMouseEvent.bind(this), false);
    this.canvasElement.addEventListener('mouseup', this.handleMouseEvent.bind(this), false);
    this.canvasElement.addEventListener('mousemove', this.handleMouseEvent.bind(this), false);
    this.canvasElement.addEventListener('wheel', this.handleWheelEvent.bind(this), false);
    this.canvasElement.addEventListener('click', this.handleMouseEvent.bind(this), false);
    this.canvasElement.addEventListener('contextmenu', this.handleContextMenuEvent.bind(this), false);
    this.canvasElement.addEventListener('keydown', this.handleKeyEvent.bind(this), false);
    this.canvasElement.addEventListener('keyup', this.handleKeyEvent.bind(this), false);
    this.canvasElement.addEventListener('keypress', this.handleKeyEvent.bind(this), false);
    this.canvasElement.addEventListener('blur', this.handleBlurEvent.bind(this), false);
    this.titleElement = this.canvasContainerElement.createChild('div', 'screencast-element-title monospace hidden');
    this.tagNameElement = this.titleElement.createChild('span', 'screencast-tag-name');
    this.attributeElement = this.titleElement.createChild('span', 'screencast-attribute');
    UI.UIUtils.createTextChild(this.titleElement, ' ');
    const dimension = this.titleElement.createChild('span', 'screencast-dimension');
    this.nodeWidthElement = dimension.createChild('span');
    UI.UIUtils.createTextChild(dimension, ' × ');
    this.nodeHeightElement = dimension.createChild('span');
    this.titleElement.style.top = '0';
    this.titleElement.style.left = '0';

    this.context = this.canvasElement.getContext('2d') as CanvasRenderingContext2D;
    this.checkerboardPattern = this.createCheckerboardPattern(this.context);

    this.shortcuts[UI.KeyboardShortcut.KeyboardShortcut.makeKey('l', UI.KeyboardShortcut.Modifiers.Ctrl.value)] =
        this.focusNavigationBar.bind(this);

    SDK.TargetManager.TargetManager.instance().addEventListener(
        SDK.TargetManager.Events.SUSPEND_STATE_CHANGED, this.onSuspendStateChange, this);
    this.updateGlasspane();
  }

  #onTabSelection = (event: MessageEvent): void => {
    if (event.source !== window.parent || event.origin !== window.location.origin ||
        event.data?.type !== 'lexmount:viewer-selection' || typeof event.data.selected !== 'boolean') {
      return;
    }
    this.#selected = event.data.selected;
    this.#updateCasting();
  };

  #updateCasting = (): void => {
    if (!this.#selected || document.hidden) {
      this.stopCasting();
    } else {
      void this.startCasting();
    }
  };

  override wasShown(): void {
    const managed = new URLSearchParams(window.location.search).get('lexmountViewerTab') === '1';
    if (managed && window.frameElement) {
      this.#selected = window.frameElement.classList.contains('active');
      window.addEventListener('message', this.#onTabSelection);
    }
    document.addEventListener('visibilitychange', this.#updateCasting);
  }

  override willHide(): void {
    window.removeEventListener('message', this.#onTabSelection);
    document.removeEventListener('visibilitychange', this.#updateCasting);
    window.clearTimeout(this.deferredCasting);
    this.stopCasting();
  }

  private async startCasting(): Promise<void> {
    if (!this.#selected || document.hidden || SDK.TargetManager.TargetManager.instance().allTargetsSuspended()) {
      return;
    }

    if (this.#failure) {
      this.#showPreviewStatus(this.#failure);
      return;
    }
    if (this.isCasting) {
      return;
    }
    this.isCasting = true;

    const maxImageDimension = 2048;
    const dimensions = this.viewportDimensions();
    if (dimensions.width <= 0 || dimensions.height <= 0) {
      this.isCasting = false;
      return;
    }
    dimensions.width *= window.devicePixelRatio;
    dimensions.height *= window.devicePixelRatio;
    // Note: startScreencast width and height are expected to be integers so must be floored.
    const attempt = new AbortController();
    this.#castAttempt = attempt;
    const evenLimit = (size: number, minimum: number): number =>
        Math.floor(Math.min(maxImageDimension, Math.max(minimum, size)) / 2) * 2;
    const preferredWindow = new URLSearchParams(window.location.search).get('lexmountScreencastWindow') === '1' ? 1 : 6;
    try {
      const operationId = await this.screenCaptureModel.startH264Screencast({
        maxWidth: evenLimit(dimensions.width, 1280),
        maxHeight: evenLimit(dimensions.height, 720),
        window: preferredWindow,
        signal: attempt.signal,
        onStarted: window => this.#onStreamStarted(window),
        onRecovering: () => {
          if (!attempt.signal.aborted) {
            this.#showPreviewStatus('recovering');
          }
        },
        onUnavailable: reason => this.#showPreviewStatus(reason),
        onFrame: (frame, metadata) => !attempt.signal.aborted && this.#paintVideoFrame(frame, metadata),
      }, this.screencastVisibilityChanged.bind(this));
      if (attempt.signal.aborted) {
        this.screenCaptureModel.stopH264Screencast(operationId);
        return;
      }
      this.screencastOperationId = operationId;
    } catch {
      if (!attempt.signal.aborted) {
        this.#showPreviewStatus('unavailable');
      }
      return;
    }
    if (this.overlayModel) {
      this.overlayModel.setHighlighter(this);
    }
  }

  #showPreviewStatus(reason: SDK.ScreenCaptureModel.PreviewFailure|'recovering'): void {
    if (reason !== 'recovering') {
      this.#failure = reason;
    }
    const messages = {
      recovering: i18nString(UIStrings.previewRecovering),
      unavailable: i18nString(UIStrings.previewUnavailable),
      decoder: i18nString(UIStrings.previewDecoderUnavailable),
      browser: i18nString(UIStrings.previewBrowserUnavailable),
      gateway: i18nString(UIStrings.previewGatewayUnavailable),
    };
    this.#closeVideoFrame();
    this.viewportElement.classList.add('hidden');
    this.#statusMessage.textContent = messages[reason];
    this.#retryButton.classList.toggle('hidden', reason === 'recovering');
    this.#statusElement.classList.remove('hidden');
  }

  private stopCasting(): void {
    window.clearTimeout(this.deferredCasting);
    if (!this.isCasting) {
      return;
    }
    this.#statusElement.classList.add('hidden');
    this.viewportElement.classList.add('hidden');
    this.#castAttempt?.abort();
    this.#castAttempt = undefined;
    if (this.screencastOperationId !== undefined) {
      this.screenCaptureModel.stopH264Screencast(this.screencastOperationId);
    }
    this.screencastOperationId = undefined;
    this.isCasting = false;
    this.#closeVideoFrame();
    for (const emulationModel of SDK.TargetManager.TargetManager.instance().models(SDK.EmulationModel.EmulationModel)) {
      void emulationModel.overrideEmulateTouch(false);
    }
    if (this.overlayModel) {
      this.overlayModel.setHighlighter(null);
    }
  }

  #closeVideoFrame(): void {
    this.#videoFrame?.close();
    this.#videoFrame = undefined;
    this.#videoMetadata = undefined;
  }

  #onStreamStarted(window: number): void {
    this.viewportElement.classList.add('hidden');
    this.#closeVideoFrame();
    this.#drawn = 0;
    this.#firstDraw = 0;
    this.#lastDraw = 0;
    this.#longestDrawGap = 0;
    Object.assign(this.canvasElement.dataset, {
      screencastFormat: 'h264',
      screencastWindow: String(window),
      screencastDrawnFrames: '0',
      screencastDrawnFps: '0',
      screencastMaxDrawGapMs: '0',
    });
  }

  #paintVideoFrame(frame: VideoFrame, metadata: Protocol.Page.ScreencastFrameMetadata): boolean {
    this.#videoFrame?.close();
    this.#videoFrame = frame.clone();
    this.#videoMetadata = metadata;
    this.#updateFrameGeometry(metadata, frame.displayWidth);
    if (!this.repaint()) {
      this.viewportElement.classList.add('hidden');
      this.#closeVideoFrame();
      return false;
    }
    this.#statusElement.classList.add('hidden');
    const now = performance.now();
    if (this.#drawn === 0) {
      this.#firstDraw = now;
    } else {
      this.#longestDrawGap = Math.max(this.#longestDrawGap, now - this.#lastDraw);
    }
    ++this.#drawn;
    this.#lastDraw = now;
    const elapsed = now - this.#firstDraw;
    this.canvasElement.dataset.screencastDrawnFrames = String(this.#drawn);
    this.canvasElement.dataset.screencastDrawnFps =
        elapsed > 0 ? ((this.#drawn - 1) * 1000 / elapsed).toFixed(2) : '0';
    this.canvasElement.dataset.screencastMaxDrawGapMs = this.#longestDrawGap.toFixed(2);
    return true;
  }

  #updateFrameGeometry(metadata: Protocol.Page.ScreencastFrameMetadata, frameWidth: number): void {
    this.pageScaleFactor = metadata.pageScaleFactor;
    this.screenOffsetTop = metadata.offsetTop;
    this.scrollOffsetX = metadata.scrollOffsetX;
    this.scrollOffsetY = metadata.scrollOffsetY;
    const deviceSizeRatio = metadata.deviceHeight / metadata.deviceWidth;
    const dimensionsCSS = this.viewportDimensions();
    this.imageZoom = Math.min(dimensionsCSS.width / frameWidth, dimensionsCSS.height / (frameWidth * deviceSizeRatio));
    this.viewportElement.classList.remove('hidden');
    this.screenZoom = frameWidth * this.imageZoom / metadata.deviceWidth;
    this.viewportElement.style.width = metadata.deviceWidth * this.screenZoom + 'px';
    this.viewportElement.style.height = metadata.deviceHeight * this.screenZoom + 'px';
  }

  private isInputBlocked(): boolean {
    return !this.#videoFrame || !this.glassPaneElement.classList.contains('hidden');
  }

  private screencastVisibilityChanged(visible: boolean): void {
    this.targetInactive = !visible;
    this.updateGlasspane();
  }

  private onSuspendStateChange(): void {
    if (SDK.TargetManager.TargetManager.instance().allTargetsSuspended()) {
      this.stopCasting();
    } else {
      void this.startCasting();
    }
    this.updateGlasspane();
  }

  private updateGlasspane(): void {
    if (this.targetInactive) {
      this.glassPaneElement.textContent = i18nString(UIStrings.theTabIsInactive);
      this.glassPaneElement.classList.remove('hidden');
    } else if (SDK.TargetManager.TargetManager.instance().allTargetsSuspended()) {
      this.glassPaneElement.textContent = i18nString(UIStrings.profilingInProgress);
      this.glassPaneElement.classList.remove('hidden');
    } else {
      this.glassPaneElement.classList.add('hidden');
    }
  }

  private async handleMouseEvent(event: MouseEvent): Promise<void> {
    if (this.isInputBlocked()) {
      event.consume();
      return;
    }
    if (!this.pageScaleFactor || !this.domModel) {
      return;
    }
    if (!this.inspectModeConfig) {
      if (this.inputModel) {
        this.inputModel.emitMouseEvent(event, this.screenOffsetTop, this.screenZoom);
      }
      event.preventDefault();
      if (event.type === 'mousedown') {
        this.canvasElement.focus();
      }
      return;
    }

    const position = this.convertIntoScreenSpace(event);
    const node = await this.domModel.nodeForLocation(
        Math.floor(position.x / this.pageScaleFactor + this.scrollOffsetX),
        Math.floor(position.y / this.pageScaleFactor + this.scrollOffsetY),
        Common.Settings.Settings.instance().moduleSetting('show-ua-shadow-dom').get());
    if (!node) {
      return;
    }

    if (event.type === 'mousemove') {
      void this.updateHighlightInOverlayAndRepaint({node, selectorList: undefined}, this.inspectModeConfig);
      this.domModel.overlayModel().nodeHighlightRequested({nodeId: node.id});
    } else if (event.type === 'click') {
      this.domModel.overlayModel().inspectNodeRequested({backendNodeId: node.backendNodeId()});
    }
  }

  private async handleWheelEvent(event: WheelEvent): Promise<void> {
    if (this.isInputBlocked()) {
      event.consume();
      return;
    }
    if (!this.pageScaleFactor || !this.domModel) {
      return;
    }
    if (this.inputModel) {
      this.inputModel.emitWheelEvent(event, this.screenOffsetTop, this.screenZoom);
    }
    event.preventDefault();
  }

  // guojinghua@lexmount: change to async function
  private async handleKeyEvent(event: KeyboardEvent): Promise<void> {
    if (this.isInputBlocked()) {
      event.consume();
      return;
    }

    // guojinghua@lexmount: toolkit for copy & paste across remote browser
    if (document.activeElement === this.canvasElement) {
      if (event.type === 'keydown' && !event.repeat) {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
          switch(event.key.toLowerCase()) {
            case 'c':
              await this.copyRemoteSelectionToClipboard();
              break;
            case 'v':
              if (await this.pasteClipboardTextToRemote()) {
                event.consume();
                this.canvasElement.focus();
                return;
              }
              break;
          }
        }
      }
    }

    const shortcutKey = UI.KeyboardShortcut.KeyboardShortcut.makeKeyFromEvent(event);
    const handler = this.shortcuts[shortcutKey];
    if (handler?.(event)) {
      event.consume();
      return;
    }

    if (this.inputModel) {
      this.inputModel.emitKeyEvent(event);
    }
    event.consume();
    this.canvasElement.focus();
  }

  // guojinghua@lexmount: function for copying text from remote browser
  private async copyRemoteSelectionToClipboard(): Promise<boolean> {
    const expression = `(() => {
      const activeElement = (() => {
        let element = document.activeElement;
        while (element && element.shadowRoot && element.shadowRoot.activeElement) {
          element = element.shadowRoot.activeElement;
        }
        return element;
      })();
      if (activeElement) {
        const tagName = activeElement.tagName ? activeElement.tagName.toLowerCase() : '';
        const type = activeElement.type ? activeElement.type.toLowerCase() : '';
        const hasTextSelection = (tagName === 'textarea' || tagName === 'input') && type !== 'password' &&
            typeof activeElement.selectionStart === 'number' && typeof activeElement.selectionEnd === 'number';
        if (hasTextSelection && activeElement.selectionStart !== activeElement.selectionEnd) {
          return activeElement.value.slice(activeElement.selectionStart, activeElement.selectionEnd);
        }
      }
      const selection = window.getSelection ? window.getSelection() : null;
      return selection ? selection.toString() : '';
    })()`;
    const response = await this.screenCaptureModel.target().runtimeAgent().invoke_evaluate({
      expression,
      returnByValue: true,
      silent: true,
    });
    if (response.result?.value) {
      await navigator.clipboard.writeText(response.result.value);
      return true;
    }
    return false;
  }

  // guojinghua@lexmount: function for pasting text to remote browser
  private async pasteClipboardTextToRemote(): Promise<boolean> {
    const text = await navigator.clipboard.readText();
    if (!text) {
      return false;
    }

    await this.inputModel?.emitText(text);
    return true;
  }

  private handleBlurEvent(): void {
    if (this.inputModel && this.mouseInputToggle?.disabled) {
      const event = new MouseEvent('mouseup');
      this.inputModel.emitMouseEvent(event, this.screenOffsetTop, this.screenZoom);
    }
  }

  private handleContextMenuEvent(event: Event): void {
    event.consume(true);
  }

  private convertIntoScreenSpace(event: MouseEvent): Point {
    return {
      x: Math.round(event.offsetX / this.screenZoom),
      y: Math.round(event.offsetY / this.screenZoom - this.screenOffsetTop),
    };
  }

  override onResize(): void {
    if (this.deferredCasting) {
      clearTimeout(this.deferredCasting);
      delete this.deferredCasting;
    }

    if (this.#videoFrame && this.#videoMetadata) {
      this.#updateFrameGeometry(this.#videoMetadata, this.#videoFrame.displayWidth);
      this.repaint();
      return;
    }
    if (this.isCasting) {
      return;
    }
    this.stopCasting();
    this.deferredCasting = window.setTimeout(this.startCasting.bind(this), 100);
  }

  highlightInOverlay(data: SDK.OverlayModel.HighlightData, config: Protocol.Overlay.HighlightConfig|null): void {
    void this.updateHighlightInOverlayAndRepaint(data, config);
  }

  private async updateHighlightInOverlayAndRepaint(
      data: SDK.OverlayModel.HighlightData, config: Protocol.Overlay.HighlightConfig|null): Promise<void> {
    let node: SDK.DOMModel.DOMNode|null = null;
    if ('node' in data) {
      node = data.node;
    }
    if (!node && 'deferredNode' in data) {
      node = await data.deferredNode.resolvePromise();
    }
    if (!node && 'object' in data) {
      const domModel = data.object.runtimeModel().target().model(SDK.DOMModel.DOMModel);
      if (domModel) {
        node = await domModel.pushObjectAsNodeToFrontend(data.object);
      }
    }

    this.highlightNode = node;
    this.highlightConfig = config;
    if (!node) {
      this.model = null;
      this.config = null;
      this.node = null;
      this.titleElement.classList.add('hidden');
      this.repaint();
      return;
    }

    this.node = node;
    void node.boxModel().then(model => {
      if (!model || !this.pageScaleFactor) {
        this.repaint();
        return;
      }
      this.model = this.scaleModel(model);
      this.config = config;
      this.repaint();
    });
  }

  private scaleModel(model: Protocol.DOM.BoxModel): Protocol.DOM.BoxModel {
    function scaleQuad(this: ScreencastView, quad: Protocol.DOM.Quad): void {
      for (let i = 0; i < quad.length; i += 2) {
        quad[i] = quad[i] * this.pageScaleFactor * this.screenZoom;
        quad[i + 1] = (quad[i + 1] * this.pageScaleFactor + this.screenOffsetTop) * this.screenZoom;
      }
    }

    scaleQuad.call(this, model.content);
    scaleQuad.call(this, model.padding);
    scaleQuad.call(this, model.border);
    scaleQuad.call(this, model.margin);
    return model;
  }

  private repaint(): boolean {
    const model = this.model;
    const config = this.config;
    const source = this.#videoFrame;
    if (!source) {
      return false;
    }

    const {displayWidth: width, displayHeight: height} = source;
    const canvasWidth = this.canvasElement.getBoundingClientRect().width;
    const canvasHeight = this.canvasElement.getBoundingClientRect().height;
    if (!canvasWidth || !canvasHeight) {
      return false;
    }
    this.canvasElement.width = window.devicePixelRatio * canvasWidth;
    this.canvasElement.height = window.devicePixelRatio * canvasHeight;

    this.context.save();
    this.context.scale(window.devicePixelRatio, window.devicePixelRatio);

    // Paint top and bottom gutter.
    this.context.save();
    if (this.checkerboardPattern) {
      this.context.fillStyle = this.checkerboardPattern;
    }
    this.context.fillRect(0, 0, canvasWidth, this.screenOffsetTop * this.screenZoom);
    this.context.fillRect(
        0, this.screenOffsetTop * this.screenZoom + height * this.imageZoom, canvasWidth,
        canvasHeight);
    this.context.restore();

    if (model && config) {
      this.context.save();
      const quads = [];
      const isTransparent = (color: Protocol.DOM.RGBA): boolean => Boolean(color.a && color.a === 0);
      if (model.content && config.contentColor && !isTransparent(config.contentColor)) {
        quads.push({quad: model.content, color: config.contentColor});
      }
      if (model.padding && config.paddingColor && !isTransparent(config.paddingColor)) {
        quads.push({quad: model.padding, color: config.paddingColor});
      }
      if (model.border && config.borderColor && !isTransparent(config.borderColor)) {
        quads.push({quad: model.border, color: config.borderColor});
      }
      if (model.margin && config.marginColor && !isTransparent(config.marginColor)) {
        quads.push({quad: model.margin, color: config.marginColor});
      }

      for (let i = quads.length - 1; i > 0; --i) {
        this.drawOutlinedQuadWithClip(quads[i].quad, quads[i - 1].quad, quads[i].color);
      }
      if (quads.length > 0) {
        this.drawOutlinedQuad(quads[0].quad, quads[0].color);
      }
      this.context.restore();

      this.drawElementTitle();

      this.context.globalCompositeOperation = 'destination-over';
    }

    this.context.drawImage(
        source, 0, this.screenOffsetTop * this.screenZoom, width * this.imageZoom, height * this.imageZoom);
    this.context.restore();
    return true;
  }

  private cssColor(color: Protocol.DOM.RGBA): string {
    if (!color) {
      return 'transparent';
    }
    return Common.Color.Legacy.fromRGBA([color.r, color.g, color.b, color.a !== undefined ? color.a : 1])
               .asString(Common.Color.Format.RGBA) ||
        '';
  }

  private quadToPath(quad: Protocol.DOM.Quad): CanvasRenderingContext2D {
    this.context.beginPath();
    this.context.moveTo(quad[0], quad[1]);
    this.context.lineTo(quad[2], quad[3]);
    this.context.lineTo(quad[4], quad[5]);
    this.context.lineTo(quad[6], quad[7]);
    this.context.closePath();
    return this.context;
  }

  private drawOutlinedQuad(quad: Protocol.DOM.Quad, fillColor: Protocol.DOM.RGBA): void {
    this.context.save();
    this.context.lineWidth = 2;
    this.quadToPath(quad).clip();
    this.context.fillStyle = this.cssColor(fillColor);
    this.context.fill();
    this.context.restore();
  }

  private drawOutlinedQuadWithClip(quad: Protocol.DOM.Quad, clipQuad: Protocol.DOM.Quad, fillColor: Protocol.DOM.RGBA):
      void {
    this.context.fillStyle = this.cssColor(fillColor);
    this.context.save();
    this.context.lineWidth = 0;
    this.quadToPath(quad).fill();
    this.context.globalCompositeOperation = 'destination-out';
    this.context.fillStyle = 'red';
    this.quadToPath(clipQuad).fill();
    this.context.restore();
  }

  private drawElementTitle(): void {
    if (!this.node) {
      return;
    }

    const canvasWidth = this.canvasElement.getBoundingClientRect().width;
    const canvasHeight = this.canvasElement.getBoundingClientRect().height;

    const lowerCaseName = this.node.localName() || this.node.nodeName().toLowerCase();
    this.tagNameElement.textContent = lowerCaseName;

    this.attributeElement.textContent = getAttributesForElementTitle(this.node);
    this.nodeWidthElement.textContent = String(this.model ? this.model.width : 0);
    this.nodeHeightElement.textContent = String(this.model ? this.model.height : 0);

    this.titleElement.classList.remove('hidden');
    const titleWidth = this.titleElement.offsetWidth + 6;
    const titleHeight = this.titleElement.offsetHeight + 4;

    const anchorTop = this.model ? this.model.margin[1] : 0;
    const anchorBottom = this.model ? this.model.margin[7] : 0;

    const arrowHeight = 7;
    let renderArrowUp = false;
    let renderArrowDown = false;

    let boxX = Math.max(2, this.model ? this.model.margin[0] : 0);
    if (boxX + titleWidth > canvasWidth) {
      boxX = canvasWidth - titleWidth - 2;
    }

    let boxY;
    if (anchorTop > canvasHeight) {
      boxY = canvasHeight - titleHeight - arrowHeight;
      renderArrowDown = true;
    } else if (anchorBottom < 0) {
      boxY = arrowHeight;
      renderArrowUp = true;
    } else if (anchorBottom + titleHeight + arrowHeight < canvasHeight) {
      boxY = anchorBottom + arrowHeight - 4;
      renderArrowUp = true;
    } else if (anchorTop - titleHeight - arrowHeight > 0) {
      boxY = anchorTop - titleHeight - arrowHeight + 3;
      renderArrowDown = true;
    } else {
      boxY = arrowHeight;
    }

    this.context.save();
    this.context.translate(0.5, 0.5);
    this.context.beginPath();
    this.context.moveTo(boxX, boxY);
    if (renderArrowUp) {
      this.context.lineTo(boxX + 2 * arrowHeight, boxY);
      this.context.lineTo(boxX + 3 * arrowHeight, boxY - arrowHeight);
      this.context.lineTo(boxX + 4 * arrowHeight, boxY);
    }
    this.context.lineTo(boxX + titleWidth, boxY);
    this.context.lineTo(boxX + titleWidth, boxY + titleHeight);
    if (renderArrowDown) {
      this.context.lineTo(boxX + 4 * arrowHeight, boxY + titleHeight);
      this.context.lineTo(boxX + 3 * arrowHeight, boxY + titleHeight + arrowHeight);
      this.context.lineTo(boxX + 2 * arrowHeight, boxY + titleHeight);
    }
    this.context.lineTo(boxX, boxY + titleHeight);
    this.context.closePath();
    this.context.fillStyle = 'var(--sys-color-yellow-container)';
    this.context.fill();
    this.context.strokeStyle = 'var(--sys-color-outline)';
    this.context.stroke();

    this.context.restore();

    this.titleElement.style.top = (boxY + 3) + 'px';
    this.titleElement.style.left = (boxX + 3) + 'px';
  }

  private viewportDimensions(): {width: number, height: number} {
    const width = this.element.offsetWidth;
    const height = this.element.offsetHeight - NAVBAR_HEIGHT;
    return {width, height};
  }

  setInspectMode(mode: Protocol.Overlay.InspectMode, config: Protocol.Overlay.HighlightConfig): Promise<void> {
    this.inspectModeConfig = mode !== Protocol.Overlay.InspectMode.None ? config : null;
    return Promise.resolve();
  }

  highlightFrame(_frameId: string): void {
  }

  private createCheckerboardPattern(context: CanvasRenderingContext2D): CanvasPattern|null {
    const pattern = document.createElement('canvas');
    const size = 32;
    pattern.width = size * 2;
    pattern.height = size * 2;
    const pctx = pattern.getContext('2d', {willReadFrequently: true}) as CanvasRenderingContext2D;

    pctx.fillStyle = 'var(--sys-color-neutral-outline)';
    pctx.fillRect(0, 0, size * 2, size * 2);

    pctx.fillStyle = 'var(--sys-color-surface-variant)';
    pctx.fillRect(0, 0, size, size);
    pctx.fillRect(size, size, size, size);
    return context.createPattern(pattern, 'repeat');
  }

  private createNavigationBar(): void {
    this.navigationBar = this.element.createChild('div', 'screencast-navigation');

    this.navigationBack = this.navigationBar.createChild('button', 'navigation');
    this.navigationBack.appendChild(IconButton.Icon.create('arrow-back'));
    this.navigationBack.disabled = true;
    UI.ARIAUtils.setLabel(this.navigationBack, i18nString(UIStrings.back));

    this.navigationForward = this.navigationBar.createChild('button', 'navigation');
    this.navigationForward.appendChild(IconButton.Icon.create('arrow-forward'));
    this.navigationForward.disabled = true;
    UI.ARIAUtils.setLabel(this.navigationForward, i18nString(UIStrings.forward));

    this.navigationReload = this.navigationBar.createChild('button', 'navigation');
    this.navigationReload.appendChild(IconButton.Icon.create('refresh'));
    UI.ARIAUtils.setLabel(this.navigationReload, i18nString(UIStrings.reload));

    this.navigationUrl = this.navigationBar.appendChild(UI.UIUtils.createInput());
    this.navigationUrl.type = 'text';
    UI.ARIAUtils.setLabel(this.navigationUrl, i18nString(UIStrings.addressBar));

    this.mouseInputToggle = this.navigationBar.createChild('button');
    this.mouseInputToggle.disabled = true;
    {
      this.mouseInputToggleIcon = this.mouseInputToggle.appendChild(new IconButton.Icon.Icon());
      this.mouseInputToggleIcon.name = 'mouse';
      this.mouseInputToggleIcon.classList.toggle('toggled', true);
    }
    UI.ARIAUtils.setLabel(this.mouseInputToggle, i18nString(UIStrings.mouseInput));

    this.touchInputToggle = this.navigationBar.createChild('button');
    this.touchInputToggleIcon = this.touchInputToggle.appendChild(IconButton.Icon.create('touch-app'));
    UI.ARIAUtils.setLabel(this.touchInputToggle, i18nString(UIStrings.touchInput));

    // guojinghua@lexmount: add screencast toggle button
    const lexmountDevtoolsParams = new URLSearchParams(window.location.search || '');
    const lexmountDevtoolsModeEnabled = lexmountDevtoolsParams.get('isdevtools') === 'true' ||
        lexmountDevtoolsParams.get('enable_devtools_mode') === 'true';
    if (lexmountDevtoolsModeEnabled) {
      // guojinghua@lexmount: add screencast toggle button
      this.inspectorToggle = this.navigationBar.createChild('button');
      this.inspectorToggleIcon = this.inspectorToggle.appendChild(IconButton.Icon.create('global'));
      // TODO(guojinghua): i18n
      UI.ARIAUtils.setLabel(this.inspectorToggle, 'Toggle inspector view');
      this.inspectorToggle.addEventListener('click', this.#toggleInspectorView.bind(this), false);
    }

    this.navigationProgressBar = new ProgressTracker(
        this.resourceTreeModel, this.networkManager, this.navigationBar.createChild('div', 'progress'));

    if (this.resourceTreeModel) {
      this.navigationBack.addEventListener('click', this.navigateToHistoryEntry.bind(this, -1), false);
      this.navigationForward.addEventListener('click', this.navigateToHistoryEntry.bind(this, 1), false);
      this.navigationReload.addEventListener('click', this.navigateReload.bind(this), false);
      this.navigationUrl.addEventListener('keyup', this.navigationUrlKeyUp.bind(this), true);
      this.touchInputToggle.addEventListener('click', this.#toggleTouchEmulation.bind(this, true), false);
      this.mouseInputToggle.addEventListener('click', this.#toggleTouchEmulation.bind(this, false), false);
      void this.requestNavigationHistory();
      this.resourceTreeModel.addEventListener(
          SDK.ResourceTreeModel.Events.PrimaryPageChanged, this.requestNavigationHistoryEvent, this);
      this.resourceTreeModel.addEventListener(
          SDK.ResourceTreeModel.Events.CachedResourcesLoaded, this.requestNavigationHistoryEvent, this);
    }
  }

  private navigateToHistoryEntry(offset: number): void {
    if (!this.resourceTreeModel) {
      return;
    }
    const newIndex = (this.historyIndex || 0) + offset;
    if (!this.historyEntries || newIndex < 0 || newIndex >= this.historyEntries.length) {
      return;
    }
    this.resourceTreeModel.navigateToHistoryEntry(this.historyEntries[newIndex]);
    void this.requestNavigationHistory();
  }

  private navigateReload(): void {
    if (!this.resourceTreeModel) {
      return;
    }
    this.resourceTreeModel.reloadPage();
  }

  private navigationUrlKeyUp(event: KeyboardEvent): void {
    if (event.key !== 'Enter') {
      return;
    }
    let url: string = this.navigationUrl.value;
    if (!url) {
      return;
    }
    if (!url.match(SCHEME_REGEX)) {
      url = 'http://' + url;
    }
    if (this.resourceTreeModel) {
      void this.resourceTreeModel.navigate(url as Platform.DevToolsPath.UrlString);
    }
    this.canvasElement.focus();
  }

  #toggleTouchEmulation(value: boolean): void {
    if (!this.canvasContainerElement || !this.isCasting || !this.mouseInputToggle || !this.touchInputToggle ||
        !this.mouseInputToggleIcon || !this.touchInputToggleIcon) {
      return;
    }
    const models = SDK.TargetManager.TargetManager.instance().models(SDK.EmulationModel.EmulationModel);
    for (const model of models) {
      void model.overrideEmulateTouch(value);
    }
    this.mouseInputToggle.disabled = !value;
    this.touchInputToggle.disabled = value;
    this.mouseInputToggleIcon.classList.toggle('toggled', this.mouseInputToggle.disabled);
    this.touchInputToggleIcon.classList.toggle('toggled', this.touchInputToggle.disabled);
    this.canvasContainerElement.classList.toggle('touchable', value);
  }

  // guojinghua@lexmount: click handler for inspector toggle button
  private inspectorToggle?: HTMLButtonElement;
  private inspectorToggleIcon?: IconButton.Icon.Icon;
  async #toggleInspectorView(): Promise<void> {
    if (!this.inspectorToggle || !this.inspectorToggleIcon) {
      return;
    }
    const {ScreencastApp} = await import('./ScreencastApp.js');
    ScreencastApp.instance().toggleInspectorView();
    this.inspectorToggleIcon.classList.toggle('toggled', !this.inspectorToggleIcon.classList.contains('toggled'));
  }

  private requestNavigationHistoryEvent(): void {
    void this.requestNavigationHistory();
  }

  private async requestNavigationHistory(): Promise<void> {
    const history = this.resourceTreeModel ? await this.resourceTreeModel.navigationHistory() : null;
    if (!history) {
      return;
    }

    this.historyIndex = history.currentIndex;
    this.historyEntries = history.entries;

    this.navigationBack.disabled = this.historyIndex === 0;
    this.navigationForward.disabled = this.historyIndex === (this.historyEntries.length - 1);

    let url: string = this.historyEntries[this.historyIndex].url;
    const match = url.match(HTTP_REGEX);
    if (match) {
      url = match[1];
    }
    Host.InspectorFrontendHost.InspectorFrontendHostInstance.inspectedURLChanged(
        url as Platform.DevToolsPath.UrlString);
    this.navigationUrl.value = decodeURI(url);
  }

  private focusNavigationBar(): boolean {
    this.navigationUrl.focus();
    this.navigationUrl.select();
    return true;
  }
}

export const NAVBAR_HEIGHT = 29;
export const HTTP_REGEX = /^http:\/\/(.+)/;
export const SCHEME_REGEX = /^(https?|about|chrome):/;

export class ProgressTracker {
  private element: HTMLElement;
  private requestIds: Map<string, SDK.NetworkRequest.NetworkRequest>|null;
  private startedRequests: number;
  private finishedRequests: number;
  private maxDisplayedProgress: number;

  constructor(
      resourceTreeModel: SDK.ResourceTreeModel.ResourceTreeModel|null,
      networkManager: SDK.NetworkManager.NetworkManager|null, element: HTMLElement) {
    this.element = element;
    if (resourceTreeModel) {
      resourceTreeModel.addEventListener(
          SDK.ResourceTreeModel.Events.PrimaryPageChanged, this.onPrimaryPageChanged, this);
      resourceTreeModel.addEventListener(SDK.ResourceTreeModel.Events.Load, this.onLoad, this);
    }
    if (networkManager) {
      networkManager.addEventListener(SDK.NetworkManager.Events.RequestStarted, this.onRequestStarted, this);
      networkManager.addEventListener(SDK.NetworkManager.Events.RequestFinished, this.onRequestFinished, this);
    }
    this.requestIds = null;
    this.startedRequests = 0;
    this.finishedRequests = 0;
    this.maxDisplayedProgress = 0;
  }

  private onPrimaryPageChanged(): void {
    this.requestIds = new Map();
    this.startedRequests = 0;
    this.finishedRequests = 0;
    this.maxDisplayedProgress = 0;
    this.updateProgress(0.1);  // Display first 10% on navigation start.
  }

  private onLoad(): void {
    this.requestIds = null;
    this.updateProgress(1);  // Display 100% progress on load, hide it in 0.5s.
    window.setTimeout(() => {
      if (!this.navigationProgressVisible()) {
        this.displayProgress(0);
      }
    }, 500);
  }

  private navigationProgressVisible(): boolean {
    return this.requestIds !== null;
  }

  private onRequestStarted(event: Common.EventTarget.EventTargetEvent<SDK.NetworkManager.RequestStartedEvent>): void {
    if (!this.navigationProgressVisible()) {
      return;
    }
    const request = event.data.request;
    // Ignore long-living WebSockets for the sake of progress indicator, as we won't be waiting them anyway.
    if (request.resourceType() === Common.ResourceType.resourceTypes.WebSocket) {
      return;
    }
    if (this.requestIds) {
      this.requestIds.set(request.requestId(), request);
    }
    ++this.startedRequests;
  }

  private onRequestFinished(event: Common.EventTarget.EventTargetEvent<SDK.NetworkRequest.NetworkRequest>): void {
    if (!this.navigationProgressVisible()) {
      return;
    }
    const request = event.data;
    if (this.requestIds && !this.requestIds.has(request.requestId())) {
      return;
    }
    ++this.finishedRequests;
    window.setTimeout(() => {
      this.updateProgress(
          this.finishedRequests / this.startedRequests * 0.9);  // Finished requests drive the progress up to 90%.
    }, 500);  // Delay to give the new requests time to start. This makes the progress smoother.
  }

  private updateProgress(progress: number): void {
    if (!this.navigationProgressVisible()) {
      return;
    }
    if (this.maxDisplayedProgress >= progress) {
      return;
    }
    this.maxDisplayedProgress = progress;
    this.displayProgress(progress);
  }

  private displayProgress(progress: number): void {
    this.element.style.width = (100 * progress) + '%';
  }
}

function getAttributesForElementTitle(node: SDK.DOMModel.DOMNode): string {
  const id = node.getAttribute('id');
  const className = node.getAttribute('class');

  let selector: string = id ? '#' + id : '';
  if (className) {
    selector += '.' + className.trim().replace(/\s+/g, '.');
  }

  if (selector.length > 50) {
    selector = selector.substring(0, 50) + '…';
  }

  return selector;
}
