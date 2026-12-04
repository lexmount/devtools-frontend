// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import type * as Protocol from '../../generated/protocol.js';

type Outcome = 'displayed'|'dropped'|'decode-error';
type PacketHeader = Record<string, unknown>;
type Format = 'credit-v1'|'credit-window-v1';

export interface H264Transport {
  command(method: string, params?: Record<string, unknown>): Promise<unknown>;
  subscribe(
      onFrame: (header: PacketHeader, bytes: Uint8Array<ArrayBuffer>) => void,
      onStopped: (streamId: string) => void,
      onClose: () => void): () => void;
  reconnect(): void;
}

export interface H264Options {
  maxWidth: number;
  maxHeight: number;
  window: number;
  onStarted: (window: number) => void;
  onFrame: (frame: VideoFrame, metadata: Protocol.Page.ScreencastFrameMetadata) => boolean;
  onUnsupported: () => void;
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

export function negotiateH264(result: unknown, preferredWindow: number): {flowControl: Format, window: number}|null {
  const browser = record(record(result)?.screencast);
  const gateway = record(browser?.gateway);
  if (!supportsH264(browser) || !supportsH264(gateway)) {
    return null;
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

  constructor(readonly transport: H264Transport, readonly options: H264Options) {
  }

  async start(stopLegacy: () => Promise<void>, signal?: AbortSignal): Promise<boolean> {
    if (!globalThis.isSecureContext || typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') {
      return false;
    }
    const capabilities = await this.transport.command('Lexmount.getCapabilities').catch(error => {
      if (record(error)?.code === -32601) {
        return null;
      }
      throw error;
    });
    const selection = negotiateH264(capabilities, this.options.window);
    if (!selection || signal?.aborted) {
      return false;
    }

    await stopLegacy();
    if (signal?.aborted) {
      return false;
    }
    this.#unsubscribe = this.transport.subscribe(
        (header, bytes) => this.#receive(header, bytes),
        streamId => {
          if (this.#streamId === streamId) {
            this.#reconnect();
          }
        },
        () => this.dispose());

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
      }));
      if (typeof response?.streamId !== 'string' || !response.streamId) {
        throw new Error('Missing screencast stream ID');
      }
      this.#streamId = response.streamId;
      if (signal?.aborted || response.format !== 'h264' || response.flowControl !== selection.flowControl ||
          response.maxInFlightFrames !== selection.window) {
        await this.stop();
        return false;
      }
      this.#window = selection.window;
      this.options.onStarted(selection.window);
      return true;
    } catch (error) {
      this.dispose();
      if (record(error)?.code === -32601) {
        return false;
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
    this.#streamId = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#closeDecoder();
    this.#pending.clear();
  }

  #reconnect(): void {
    if (!this.#retired) {
      this.dispose();
      this.transport.reconnect();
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
      }).catch(() => this.#reconnect());
    }
  }

  #resetDecoder(outcome: Outcome): void {
    this.#closeDecoder();
    for (const {frameId} of this.#pending.values()) {
      this.#ack(frameId, outcome);
    }
    this.#pending.clear();
  }

  #handleDecodeError(error: unknown): void {
    this.#resetDecoder('decode-error');
    if (error instanceof DOMException && error.name === 'NotSupportedError') {
      this.options.onUnsupported();
    }
  }

  #createDecoder(config: VideoDecoderConfig): VideoDecoder {
    const decoder = new VideoDecoder({
      output: frame => {
        try {
          const pending = this.#pending.get(frame.timestamp);
          if (decoder !== this.#decoder || !pending) {
            return;
          }
          const drawn = this.options.onFrame(frame, pending.metadata);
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
    if (!this.#streamId || header.streamId !== this.#streamId) {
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
      this.#resetDecoder('decode-error');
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
