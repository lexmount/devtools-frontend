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
