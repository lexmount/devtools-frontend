// Copyright 2020 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import * as Protocol from '../../generated/protocol.js';
import {createTarget} from '../../testing/EnvironmentHelpers.js';
import {
  clearAllMockConnectionResponseHandlers,
  clearMockConnectionResponseHandler,
  describeWithMockConnection,
  dispatchEvent,
  setMockConnectionResponseHandler,
} from '../../testing/MockConnection.js';

import * as SDK from './sdk.js';

const noop = () => {};

const QUALITY = 80;
const MAX_WIDTH = 10;
const MAX_HEIGHT = 20;
const EVERY_NTH_FRAME = 2;

async function expectStartScreencastCalled<T>(action: () => Promise<T>| T): Promise<{
  cdpRequest: Protocol.Page.StartScreencastRequest,
  actionResult: T,
}> {
  clearMockConnectionResponseHandler('Page.startScreencast');

  const startScreencastCalledPromise = Promise.withResolvers<Protocol.Page.StartScreencastRequest>();
  setMockConnectionResponseHandler('Page.startScreencast', (request: Protocol.Page.StartScreencastRequest) => {
    startScreencastCalledPromise.resolve(request);
    return {};
  });

  const response = await action();

  return {
    cdpRequest: await startScreencastCalledPromise.promise,
    actionResult: response,
  };
}

async function expectStopScreencastCaled<T>(action: () => Promise<T>| T): Promise<{
  actionResult: T,
}> {
  clearMockConnectionResponseHandler('Page.stopScreencast');

  const stopScreencastCalledPromise = Promise.withResolvers<void>();
  setMockConnectionResponseHandler('Page.stopScreencast', () => {
    stopScreencastCalledPromise.resolve();
    return {};
  });

  const response = await action();

  return {actionResult: response};
}

async function startMockScreencast(screenCaptureModel: SDK.ScreenCaptureModel.ScreenCaptureModel, {
  format = Protocol.Page.StartScreencastRequestFormat.Jpeg,
  quality = QUALITY,
  maxWidth = MAX_WIDTH,
  maxHeight = MAX_HEIGHT,
  everyNthFrame = EVERY_NTH_FRAME,
  onFrame = noop,
  onVisibilityChanged = noop,
}: {
  format?: Protocol.Page.StartScreencastRequestFormat,
  quality?: number,
  maxWidth?: number,
  maxHeight?: number,
  everyNthFrame?: number,
  onFrame?: () => void,
  onVisibilityChanged?: () => void,
} = {}) {
  const {
    cdpRequest,
    actionResult: id,
  } = await expectStartScreencastCalled(() => {
    return screenCaptureModel.startScreencast(
        format, quality, maxWidth, maxHeight, everyNthFrame, onFrame, onVisibilityChanged);
  });

  return {
    id,
    cdpRequest,
  };
}

async function stopMockScreencast(screenCaptureModel: SDK.ScreenCaptureModel.ScreenCaptureModel, {id}: {
  id: number,
}) {
  await expectStopScreencastCaled(() => {
    screenCaptureModel.stopScreencast(id);
  });
}

describeWithMockConnection('ScreenCaptureModel', () => {
  let target: SDK.Target.Target;
  let screenCaptureModel: SDK.ScreenCaptureModel.ScreenCaptureModel;
  beforeEach(() => {
    target = createTarget();
    const model = target.model(SDK.ScreenCaptureModel.ScreenCaptureModel);
    assert.exists(model);
    screenCaptureModel = model;
  });

  afterEach(() => {
    clearAllMockConnectionResponseHandlers();
  });

  describe('Screencasting', () => {
    it('reports unsupported H.264 without starting the native Page screencast', async () => {
      const router = target.router();
      assert.exists(router);
      const capabilities = sinon.stub(router, 'sendScreencastCommand').resolves({
        screencast: {version: 1, binary: true, formats: ['jpeg']},
      });
      const pageStart = sinon.spy(target.pageAgent(), 'invoke_startScreencast');
      const onUnavailable = sinon.stub();
      await screenCaptureModel.startH264Screencast({
        maxWidth: 1280, maxHeight: 720, window: 1, signal: new AbortController().signal,
        onFrame: () => true, onStarted: noop, onRecovering: noop, onUnavailable,
      }, noop);
      sinon.assert.notCalled(pageStart);

      // Native capture can interrupt and resume the viewer. A terminal failure still needs a manual retry.
      const {id} = await startMockScreencast(screenCaptureModel);
      await stopMockScreencast(screenCaptureModel, {id});
      await startMockScreencast(screenCaptureModel);
      sinon.assert.calledOnce(capabilities);
      sinon.assert.calledOnceWithExactly(onUnavailable, 'browser');
    });

    it('recovers from an isolated decode error and bounds a sustained loss of frames', async () => {
      let failDecode = false;
      class TestDecoder extends VideoDecoder {
        constructor(readonly callbacks: VideoDecoderInit) {
          super(callbacks);
        }
        override configure(): void {
        }
        override decode(chunk: EncodedVideoChunk): void {
          if (failDecode) {
            throw new DOMException('Decode failed', 'EncodingError');
          }
          this.callbacks.output(new VideoFrame(new Uint8Array(16 * 16 * 4), {
            format: 'RGBA', codedWidth: 16, codedHeight: 16, timestamp: chunk.timestamp,
          }));
        }
      }
      sinon.stub(window, 'VideoDecoder').value(TestDecoder);
      const clock = sinon.useFakeTimers();
      const router = target.router();
      assert.exists(router);
      const subscribe = sinon.spy(router, 'listenForLexmountScreencast');
      const peer = {version: 1, binary: true, formats: ['h264']};
      const command = sinon.stub(router, 'sendScreencastCommand').resolves({});
      command.withArgs(target.sessionId, 'Lexmount.getCapabilities').resolves({screencast: {...peer, gateway: peer}});
      command.withArgs(target.sessionId, 'Lexmount.startScreencast')
          .resolves({streamId: 's', format: 'h264', flowControl: 'credit-v1', maxInFlightFrames: 1});
      const onFrame = sinon.stub().returns(true);
      const onFailure = sinon.stub();
      const onRecovering = sinon.stub();
      const onStarted = sinon.stub();
      const signal = new AbortController().signal;
      const metadata =
          {deviceWidth: 16, deviceHeight: 16, pageScaleFactor: 1, offsetTop: 0, scrollOffsetX: 0, scrollOffsetY: 0};
      const sendFrame = (id: number): void => subscribe.firstCall.args[1].onFrame({
        streamId: 's', frameId: id, timestampUs: id, version: 1, type: 'screencastFrame', mimeType: 'video/h264',
        codec: 'avc1.42e01f', keyFrame: true, codedWidth: 16, codedHeight: 16, metadata,
      }, new Uint8Array([1]));
      try {
        await screenCaptureModel.startH264Screencast({
          maxWidth: 16, maxHeight: 16, window: 1, signal, onStarted, onFrame, onRecovering, onUnavailable: onFailure,
        }, noop);
        sendFrame(1);
        sinon.assert.calledOnce(onFrame);
        failDecode = true;
        sendFrame(2);
        sinon.assert.calledOnce(onRecovering);
        await clock.tickAsync(4_000);
        failDecode = false;
        sendFrame(3);
        await clock.tickAsync(10_000);
        sinon.assert.notCalled(onFailure);

        failDecode = true;
        sendFrame(4);
        await clock.tickAsync(4_000);
        sendFrame(5);
        await clock.tickAsync(1_000);
        sinon.assert.calledTwice(onStarted);
        await clock.tickAsync(5_000);
        sinon.assert.calledOnceWithExactly(onFailure, 'unavailable');
      } finally {
        screenCaptureModel.dispose();
        clock.restore();
      }
    });

    it('waits for a late start to be stopped before issuing the next start', async () => {
      const router = target.router();
      assert.exists(router);
      const clock = sinon.useFakeTimers();
      const send = sinon.stub(router, 'sendMessage');
      const commands = () => send.getCalls().filter(call => call.args[1] === 'Lexmount');
      try {
        const first = router.sendScreencastCommand(target.sessionId, 'Lexmount.startScreencast').catch(e => e.message);
        await clock.tickAsync(8_001);
        assert.strictEqual(await first, 'Screencast command timed out');
        const hidden = new AbortController();
        const cancelled =
            router.sendScreencastCommand(target.sessionId, 'Lexmount.startScreencast', null, hidden.signal)
                .catch(e => e.message);
        hidden.abort();
        const next = router.sendScreencastCommand(target.sessionId, 'Lexmount.startScreencast');
        assert.lengthOf(commands(), 1);
        commands()[0].args[4](null, {streamId: 'stale'});
        await clock.tickAsync(0);
        assert.lengthOf(commands(), 2);
        assert.deepEqual(commands()[1].args.slice(2, 4), ['Lexmount.stopScreencast', {streamId: 'stale'}]);
        commands()[1].args[4](null, {});
        await clock.tickAsync(0);
        assert.strictEqual(await cancelled, 'Screencast session unavailable');
        assert.lengthOf(commands(), 3);
        assert.strictEqual(String(commands()[2].args[2]), 'Lexmount.startScreencast');
        commands()[2].args[4](null, {streamId: 'new'});
        assert.deepEqual(await next, {streamId: 'new'});
      } finally {
        clock.restore();
      }
    });

    it('keeps a failed stop until the gateway confirms that stream is gone', async () => {
      const router = target.router();
      assert.exists(router);
      const commands: string[] = [];
      let stops = 0;
      sinon.stub(router, 'sendMessage').callsFake((_session, _domain, method, params, reply) => {
        commands.push(method);
        if (String(method) === 'Lexmount.stopScreencast') {
          assert.deepEqual(params, {streamId: 'old'});
          if (++stops < 3) {
            reply({code: -32000, message: 'Temporary stop failure'}, null);
          } else {
            reply({code: -32602, message: 'Unknown screencast streamId'}, null);
          }
        } else {
          reply(null, {streamId: 'new'});
        }
      });
      const start = 'Lexmount.startScreencast';
      const stop = 'Lexmount.stopScreencast';
      const failure = {code: -32000, message: 'Temporary stop failure'};
      assert.deepEqual(await router.sendScreencastCommand(target.sessionId, stop, {streamId: 'old'}).catch(e => e),
                       failure);
      assert.deepEqual(await router.sendScreencastCommand(target.sessionId, start).catch(e => e), failure);
      assert.deepEqual(commands, [stop, stop]);
      assert.deepEqual(await router.sendScreencastCommand(target.sessionId, start), {streamId: 'new'});
      assert.deepEqual(commands, [stop, stop, stop, start]);
    });

    it('accepts a delayed stop confirmation only for its own stream', async () => {
      const router = target.router();
      assert.exists(router);
      const clock = sinon.useFakeTimers();
      const send = sinon.stub(router, 'sendMessage');
      const commands = () => send.getCalls().filter(call => call.args[1] === 'Lexmount');
      try {
        const stop = (streamId: string) =>
            router.sendScreencastCommand(target.sessionId, 'Lexmount.stopScreencast', {streamId});
        const start = () => router.sendScreencastCommand(target.sessionId, 'Lexmount.startScreencast');
        const first = stop('old').catch(e => e.message);
        await clock.tickAsync(8_001);
        assert.strictEqual(await first, 'Screencast command timed out');
        const retry = start();
        assert.deepEqual(commands()[1].args.slice(2, 4), ['Lexmount.stopScreencast', {streamId: 'old'}]);
        commands()[0].args[4](null, {});
        await clock.tickAsync(0);
        assert.strictEqual(String(commands()[2].args[2]), 'Lexmount.startScreencast');
        commands()[2].args[4](null, {streamId: 'new'});
        await retry;

        const stopNew = stop('new');
        const next = start();
        commands()[1].args[4](null, {});
        await clock.tickAsync(0);
        assert.lengthOf(commands(), 4);
        commands()[3].args[4](null, {});
        await stopNew;
        await clock.tickAsync(0);
        assert.lengthOf(commands(), 5);
        commands()[4].args[4](null, {streamId: 'last'});
        assert.deepEqual(await next, {streamId: 'last'});
      } finally {
        clock.restore();
      }
    });

    it('retries a stopped stream once on the same connection, then reports failure', async () => {
      const router = target.router();
      assert.exists(router);
      const peer = {version: 1, binary: true, formats: ['h264']};
      let starts = 0;
      sinon.stub(router, 'sendScreencastCommand').callsFake(async (_sessionId, method) => {
        if (method === 'Lexmount.getCapabilities') {
          return {screencast: {...peer, gateway: peer}};
        }
        assert.strictEqual(method, 'Lexmount.startScreencast');
        return {streamId: String(++starts), format: 'h264', flowControl: 'credit-v1', maxInFlightFrames: 1};
      });
      const listen = sinon.spy(router, 'listenForLexmountScreencast');
      const pageStart = sinon.spy(target.pageAgent(), 'invoke_startScreencast');
      const restarted = Promise.withResolvers<void>();
      const unavailable = Promise.withResolvers<SDK.ScreenCaptureModel.PreviewFailure>();
      const onRecovering = sinon.stub();
      await screenCaptureModel.startH264Screencast({
        maxWidth: 1280, maxHeight: 720, window: 1, signal: new AbortController().signal,
        onFrame: () => true, onStarted: () => {
          if (starts === 2) {
            restarted.resolve();
          }
        }, onRecovering, onUnavailable: unavailable.resolve,
      }, noop);
      listen.firstCall.args[1].onStopped('1');
      await restarted.promise;
      listen.secondCall.args[1].onStopped('2');
      assert.strictEqual(await unavailable.promise, 'unavailable');
      assert.strictEqual(starts, 2);
      sinon.assert.calledOnce(onRecovering);
      sinon.assert.notCalled(pageStart);
    });

    describe('only one screencast operation', () => {
      it('startScreencast should start screen casting', async () => {
        const {cdpRequest} = await startMockScreencast(screenCaptureModel, {
          format: Protocol.Page.StartScreencastRequestFormat.Jpeg,
          quality: 1,
          maxWidth: 2,
          maxHeight: 3,
          everyNthFrame: 4,
        });

        assert.deepEqual(cdpRequest, {
          format: Protocol.Page.StartScreencastRequestFormat.Jpeg,
          quality: 1,
          maxWidth: 2,
          maxHeight: 3,
          everyNthFrame: 4
        });
      });

      it('stopScreencast should stop screen casting', async () => {
        const {id} = await startMockScreencast(screenCaptureModel);

        await stopMockScreencast(screenCaptureModel, {id});
      });

      it('stopScreencast throws an error for trying to stop screencast when there are no screencast operations in progress',
         async () => {
           try {
             await stopMockScreencast(screenCaptureModel, {id: 42});
             assert.fail('Expected `stopScreencast` to throw');
           } catch (err) {
             assert.strictEqual(err.message, 'There is no screencast operation to stop.');
           }
         });

      it('stopScreencast throws an error for trying to stop a different screencast than what is being in progress right now',
         async () => {
           await startMockScreencast(screenCaptureModel);
           try {
             await stopMockScreencast(screenCaptureModel, {id: 42});
             assert.fail('Expected `stopScreencast` to throw');
           } catch (err) {
             assert.strictEqual(
                 err.message, 'Trying to stop a screencast operation that is not being served right now.');
           }
         });
    });

    describe('multiple screencast operations', () => {
      beforeEach(() => {
        setMockConnectionResponseHandler('Page.stopScreencast', () => ({}));
      });

      it('second call to startScreencast stops the ongoing screencasting', async () => {
        await startMockScreencast(screenCaptureModel);

        // Stop screencast is called for the initial call before starting a new screencast.
        await expectStopScreencastCaled(async () => {
          await startMockScreencast(screenCaptureModel);
        });
      });

      it('only the last operation receives the callbacks', async () => {
        const initialFrameCallback = sinon.stub();
        const initialVisibilityChangeCallback = sinon.stub();
        const lastFrameCallback = sinon.stub();
        const lastVisibilityChangeCallback = sinon.stub();

        await startMockScreencast(
            screenCaptureModel, {onFrame: initialFrameCallback, onVisibilityChanged: initialVisibilityChangeCallback});
        await startMockScreencast(
            screenCaptureModel, {onFrame: lastFrameCallback, onVisibilityChanged: lastVisibilityChangeCallback});
        dispatchEvent(target, 'Page.screencastFrame', {});
        dispatchEvent(target, 'Page.screencastVisibilityChanged', {});

        sinon.assert.notCalled(initialFrameCallback);
        sinon.assert.notCalled(initialVisibilityChangeCallback);
        sinon.assert.calledOnce(lastFrameCallback);
        sinon.assert.calledOnce(lastVisibilityChangeCallback);
      });

      it('after the last operation is stopped, the previous one continues to receive callbacks', async () => {
        const initialFrameCallback = sinon.stub();
        const initialVisibilityChangeCallback = sinon.stub();
        const lastFrameCallback = sinon.stub();
        const lastVisibilityChangeCallback = sinon.stub();

        await startMockScreencast(
            screenCaptureModel, {onFrame: initialFrameCallback, onVisibilityChanged: initialVisibilityChangeCallback});
        const {id} = await startMockScreencast(
            screenCaptureModel, {onFrame: lastFrameCallback, onVisibilityChanged: lastVisibilityChangeCallback});
        await stopMockScreencast(screenCaptureModel, {id});
        dispatchEvent(target, 'Page.screencastFrame', {});
        dispatchEvent(target, 'Page.screencastVisibilityChanged', {});

        sinon.assert.calledOnce(initialFrameCallback);
        sinon.assert.calledOnce(initialVisibilityChangeCallback);
        sinon.assert.notCalled(lastFrameCallback);
        sinon.assert.notCalled(lastVisibilityChangeCallback);
      });
    });
  });
});
