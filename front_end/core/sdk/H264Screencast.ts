// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import type * as Protocol from '../../generated/protocol.js';

type Outcome = 'displayed'|'dropped'|'decode-error';
type PacketHeader = Record<string, unknown>;
export type H264Failure = 'retryable'|'unavailable'|'decoder'|'browser'|'gateway';
type Format = 'credit-v1'|'credit-window-v1';

export interface H264Transport {
  command(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  subscribe(
      onFrame: (header: PacketHeader, bytes: Uint8Array<ArrayBuffer>) => void,
      onStopped: (streamId: string) => void,
      onClose: () => void, onInvalidPacket: () => void): () => void;
}

export interface H264Options {
  maxWidth: number;
  maxHeight: number;
  window: number;
  onStarted: (window: number) => void;
  onRecovering: () => void;
  onFrame: (frame: VideoFrame, metadata: Protocol.Page.ScreencastFrameMetadata) => boolean;
  onFailure: (reason: H264Failure) => void;
}

function record(value: unknown): Record<string, unknown>|undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function supportsH264(peer: Record<string, unknown>|undefined): peer is Record<string, unknown> {
  return peer?.version === 1 && peer.binary === true && Array.isArray(peer.formats) && peer.formats.includes('h264');
}

function windowLimit(peer: Record<string, unknown>): number {
  const limit = peer.maxInFlightFrames;
  return Array.isArray(peer.flowControls) && peer.flowControls.includes('credit-window-v1') &&
          typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ?
      limit :
      1;
}

function negotiateH264(result: unknown, preferredWindow: number):
    {flowControl: Format, window: number}|'browser'|'gateway'|'unavailable' {
  const browser = record(record(result)?.screencast);
  const gateway = record(browser?.gateway);
  if (!browser) {
    return 'unavailable';
  }
  if (!supportsH264(browser)) {
    return 'browser';
  }
  if (!supportsH264(gateway)) {
    return 'gateway';
  }
  const window = Math.max(1, Math.min(preferredWindow, 8, windowLimit(browser), windowLimit(gateway)));
  return {flowControl: window > 1 ? 'credit-window-v1' : 'credit-v1', window};
}

function isDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 16 && value <= 2048 && value % 2 === 0;
}

function isFrameMetadata(value: unknown): value is Protocol.Page.ScreencastFrameMetadata {
  const data = record(value);
  if (!data) {
    return false;
  }
  const fields = ['offsetTop', 'pageScaleFactor', 'deviceWidth', 'deviceHeight', 'scrollOffsetX', 'scrollOffsetY'];
  return fields.every(key => typeof data[key] === 'number' && Number.isFinite(data[key])) &&
      Number(data.pageScaleFactor) > 0 && Number(data.deviceWidth) > 0 && Number(data.deviceHeight) > 0;
}

interface PendingFrame {
  frameId: number;
  metadata: Protocol.Page.ScreencastFrameMetadata;
}

export class H264Screencast {
  readonly #pending = new Map<number, PendingFrame>();
  #decoder?: VideoDecoder;
  #decoderConfig?: VideoDecoderConfig;
  #unsubscribe?: () => void;
  #streamId?: string;
  #lastFrameId = 0;
  #lastTimestamp = -1;
  #window = 1;
  #retired = false;
  #displayTimer?: number;
  #decodeInterruptedAt?: number;
  #earnedRetry = false;
  #firstDisplayTime?: number;
  #displayedAnotherFrame = false;

  get hasPlayedStably(): boolean {
    return this.#earnedRetry ||
        (this.#displayedAnotherFrame && this.#firstDisplayTime !== undefined &&
         (this.#decodeInterruptedAt ?? performance.now()) - this.#firstDisplayTime >= 10_000);
  }

  constructor(readonly transport: H264Transport, readonly options: H264Options) {
  }

  async start(signal: AbortSignal): Promise<H264Failure|void> {
    if (!globalThis.isSecureContext || typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') {
      return 'decoder';
    }
    const capabilities = await this.transport.command('Lexmount.getCapabilities').catch(error => {
      if (record(error)?.code === -32601) {
        return null;
      }
      throw error;
    });
    const selection = negotiateH264(capabilities, this.options.window);
    if (signal.aborted) {
      return;
    }
    if (typeof selection === 'string') {
      return selection;
    }

    this.#unsubscribe = this.transport.subscribe(
        (header, bytes) => this.#receive(header, bytes),
        streamId => {
          if (this.#streamId === streamId) {
            this.#streamId = undefined;
            this.#fail('retryable');
          }
        },
        () => this.dispose(), () => this.#fail('retryable'));

    try {
      const response = record(await this.transport.command('Lexmount.startScreencast', {
        version: 1,
        format: 'h264',
        flowControl: selection.flowControl,
        ...(selection.window > 1 ? {maxInFlightFrames: selection.window} : {}),
        everyNthFrame: 1,
        maxFramesPerSecond: 25,
        maxWidth: this.options.maxWidth,
        maxHeight: this.options.maxHeight,
      }, signal));
      if (typeof response?.streamId !== 'string' || !response.streamId) {
        throw new Error('Missing screencast stream ID');
      }
      this.#streamId = response.streamId;
      if (signal.aborted || response.format !== 'h264' || response.flowControl !== selection.flowControl ||
          response.maxInFlightFrames !== selection.window) {
        return 'unavailable';
      }
      this.#window = selection.window;
      this.#displayTimer = window.setTimeout(() => this.#fail('retryable'), 5_000);
      this.options.onStarted(selection.window);
    } catch (error) {
      this.dispose();
      if (record(error)?.code === -32601) {
        return 'unavailable';
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    const streamId = this.#streamId;
    this.dispose();
    if (streamId) {
      await this.transport.command('Lexmount.stopScreencast', {streamId});
    }
  }

  dispose(): void {
    this.#retired = true;
    window.clearTimeout(this.#displayTimer);
    this.#streamId = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#closeDecoder();
    this.#pending.clear();
  }

  #fail(reason: H264Failure): void {
    if (!this.#retired) {
      this.#retired = true;
      window.clearTimeout(this.#displayTimer);
      this.options.onFailure(reason);
    }
  }

  #closeDecoder(): void {
    const decoder = this.#decoder;
    this.#decoder = undefined;
    this.#decoderConfig = undefined;
    if (decoder && decoder.state !== 'closed') {
      decoder.close();
    }
  }

  #ack(frameId: number, outcome: Outcome): void {
    if (this.#streamId) {
      void this.transport.command('Lexmount.ackScreencastFrame', {
        streamId: this.#streamId,
        frameId,
        outcome,
      }).catch(() => this.#fail('retryable'));
    }
  }

  #resetDecoder(outcome: Outcome): void {
    this.#closeDecoder();
    for (const {frameId} of this.#pending.values()) {
      this.#ack(frameId, outcome);
    }
    this.#pending.clear();
  }

  #handleDecodeError(error?: unknown): void {
    this.#resetDecoder('decode-error');
    if (error instanceof DOMException && error.name === 'NotSupportedError') {
      this.#fail('decoder');
    } else if (!this.#retired && this.#firstDisplayTime !== undefined && this.#decodeInterruptedAt === undefined) {
      // An unchanged page may have no new frames. Start this deadline only on an actual decoding failure.
      this.#decodeInterruptedAt = performance.now();
      this.#earnedRetry = this.hasPlayedStably;
      this.options.onRecovering();
      this.#displayTimer = window.setTimeout(() => this.#fail('retryable'), 5_000);
    }
  }

  #createDecoder(config: VideoDecoderConfig): VideoDecoder {
    const decoder = new VideoDecoder({
      output: frame => {
        try {
          const pending = this.#pending.get(frame.timestamp);
          if (this.#retired || decoder !== this.#decoder || !pending) {
            return;
          }
          const drawn = this.options.onFrame(frame, pending.metadata);
          if (drawn) {
            if (this.#firstDisplayTime === undefined || this.#decodeInterruptedAt !== undefined) {
              this.#displayedAnotherFrame = false;
              this.#decodeInterruptedAt = undefined;
              this.#firstDisplayTime = performance.now();
              window.clearTimeout(this.#displayTimer);
            } else {
              this.#displayedAnotherFrame = true;
            }
          }
          this.#pending.delete(frame.timestamp);
          this.#ack(pending.frameId, drawn ? 'displayed' : 'dropped');
        } catch (error) {
          this.#handleDecodeError(error);
        } finally {
          frame.close();
        }
      },
      error: error => {
        if (decoder === this.#decoder) {
          this.#handleDecodeError(error);
        }
      },
    });
    this.#decoder = decoder;
    this.#decoderConfig = config;
    // Omitting description selects Annex B. Key access units include SPS and PPS.
    decoder.configure({...config, optimizeForLatency: true});
    return decoder;
  }

  #receive(header: PacketHeader, bytes: Uint8Array<ArrayBuffer>): void {
    if (this.#retired || !this.#streamId || header.streamId !== this.#streamId) {
      return;
    }
    const {frameId, timestampUs, keyFrame, codec, codedWidth, codedHeight, metadata} = header;
    if (typeof frameId !== 'number' || !Number.isSafeInteger(frameId) || frameId <= this.#lastFrameId) {
      return;
    }
    this.#lastFrameId = frameId;
    if (header.version !== 1 || header.type !== 'screencastFrame' || header.mimeType !== 'video/h264' ||
        typeof timestampUs !== 'number' || !Number.isSafeInteger(timestampUs) || timestampUs <= this.#lastTimestamp ||
        typeof keyFrame !== 'boolean' || typeof codec !== 'string' || !/^avc1\.[0-9a-f]{6}$/i.test(codec) ||
        !isDimension(codedWidth) || !isDimension(codedHeight) || !isFrameMetadata(metadata)) {
      this.#handleDecodeError();
      this.#ack(frameId, 'decode-error');
      return;
    }
    this.#lastTimestamp = timestampUs;

    const config = this.#decoderConfig;
    if ((config && (config.codec !== codec || config.codedWidth !== codedWidth || config.codedHeight !== codedHeight)) ||
        this.#pending.size >= this.#window) {
      this.#resetDecoder('dropped');
    }
    if (!this.#decoder && !keyFrame) {
      this.#ack(frameId, 'dropped');
      return;
    }
    this.#pending.set(timestampUs, {frameId, metadata});
    try {
      const decoder = this.#decoder ?? this.#createDecoder({codec, codedWidth, codedHeight});
      decoder.decode(new EncodedVideoChunk({
        type: keyFrame ? 'key' : 'delta',
        timestamp: timestampUs,
        data: bytes,
      }));
    } catch (error) {
      this.#handleDecodeError(error);
    }
  }
}
