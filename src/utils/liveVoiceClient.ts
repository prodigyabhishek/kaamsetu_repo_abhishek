export interface LiveVoiceCallbacks {
  onReady: () => void;
  onInputTranscript: (chunk: string) => void;
  onOutputTranscript: (chunk: string) => void;
  onError: (message: string) => void;
  onClose: () => void;
}

export interface LiveVoiceHandle {
  disconnect: () => void;
}

function float32ToPcm16Base64(float32: Float32Array): string {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64Pcm24ToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const sampleCount = Math.floor(len / 2);
  const float32 = new Float32Array(new ArrayBuffer(sampleCount * 4));
  for (let i = 0; i < sampleCount; i++) {
    float32[i] = view.getInt16(i * 2, true) / 32768;
  }
  return float32;
}

function downsampleTo16k(input: Float32Array, inputSampleRate: number): Float32Array {
  if (inputSampleRate === 16000) {
    return input;
  }
  const ratio = inputSampleRate / 16000;
  const outputLength = Math.floor(input.length / ratio);
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j];
      count++;
    }
    output[i] = count > 0 ? sum / count : input[start] || 0;
  }
  return output;
}

/**
 * Starts a real-time bidirectional Gemini Live Voice session:
 * 1. Mints an ephemeral signed session token from POST /api/voice/session-token
 * 2. Captures WebRTC microphone audio at 16kHz PCM (2048-sample frames to stay compact & low-latency)
 * 3. Streams bidirectionally over /ws/live?token=... and schedules gapless 24kHz PCM playback
 */
export async function connectLiveVoiceSession(
  params: {
    schemeName: string;
    schemePortal: string;
    languageName: string;
    checklistSummary: string;
  },
  callbacks: LiveVoiceCallbacks
): Promise<LiveVoiceHandle> {
  const tokenRes = await fetch('/api/voice/session-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const tokenData = (await tokenRes.json()) as {
    token?: string;
    wsPath?: string;
    error?: string;
  };
  if (!tokenRes.ok || !tokenData.token) {
    throw new Error(tokenData.error || 'Unable to mint live voice session token.');
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  let inputAudioCtx: AudioContext;
  try {
    inputAudioCtx = new AudioContext({ sampleRate: 16000 });
  } catch {
    inputAudioCtx = new AudioContext();
  }
  const outputAudioCtx = new AudioContext({ sampleRate: 24000 });
  void inputAudioCtx.resume().catch(() => {});
  void outputAudioCtx.resume().catch(() => {});

  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}${tokenData.wsPath || '/ws/live'}?token=${encodeURIComponent(
    tokenData.token
  )}`;
  const ws = new WebSocket(wsUrl);

  const source = inputAudioCtx.createMediaStreamSource(stream);
  // 2048 samples @ 16kHz = 4096 bytes raw PCM (~5.5 KB base64 JSON), safely below Tomcat's 8 KB default buffer
  const processor = inputAudioCtx.createScriptProcessor(2048, 1, 1);

  let nextStartTime = 0;
  let activeSources: AudioBufferSourceNode[] = [];
  let closed = false;
  let userInitiatedClose = false;
  let backendReady = false;
  let reportedError = false;

  const stopPlaybackQueue = () => {
    for (const node of activeSources) {
      try {
        node.stop();
      } catch {
        // Ignore already-stopped nodes
      }
    }
    activeSources = [];
    nextStartTime = outputAudioCtx.currentTime;
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    stopPlaybackQueue();
    try {
      processor.onaudioprocess = null;
      processor.disconnect();
      source.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    stream.getTracks().forEach((t) => t.stop());
    void inputAudioCtx.close().catch(() => {});
    void outputAudioCtx.close().catch(() => {});
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000, 'Client closed');
    }
    callbacks.onClose();
  };

  ws.onopen = () => {
    void inputAudioCtx.resume().catch(() => {});
    void outputAudioCtx.resume().catch(() => {});
    source.connect(processor);
    processor.connect(inputAudioCtx.destination);
    processor.onaudioprocess = (event) => {
      if (closed || !backendReady || ws.readyState !== WebSocket.OPEN) return;
      const raw = event.inputBuffer.getChannelData(0);
      const resampled = downsampleTo16k(raw, inputAudioCtx.sampleRate);
      // Chunk into max 2048-sample frames even if hardware sampleRate differs
      const maxSamples = 2048;
      for (let offset = 0; offset < resampled.length; offset += maxSamples) {
        const slice = resampled.subarray(offset, offset + maxSamples);
        if (slice.length === 0) continue;
        ws.send(JSON.stringify({ audio: float32ToPcm16Base64(slice) }));
      }
    };
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as {
        type?: string;
        ready?: boolean;
        audio?: string;
        data?: string;
        text?: string;
        message?: string;
        inputTranscript?: string;
        outputTranscript?: string;
        interrupted?: boolean;
        error?: string;
      };
      if (msg.ready || msg.type === 'ready') {
        backendReady = true;
        callbacks.onReady();
      }
      if (msg.error || (msg.type === 'error' && msg.message)) {
        reportedError = true;
        callbacks.onError(msg.error || msg.message || 'Live voice error');
      }
      const inText = msg.inputTranscript || (msg.type === 'input_transcript' ? msg.text : undefined);
      if (inText) {
        callbacks.onInputTranscript(inText);
      }
      const outText = msg.outputTranscript || (msg.type === 'output_transcript' ? msg.text : undefined);
      if (outText) {
        callbacks.onOutputTranscript(outText);
      }
      if (msg.interrupted || msg.type === 'interrupted') {
        stopPlaybackQueue();
      }
      const audioChunk = msg.audio || (msg.type === 'audio' ? msg.data : undefined);
      if (audioChunk) {
        void outputAudioCtx.resume().catch(() => {});
        const pcm = base64Pcm24ToFloat32(audioChunk);
        const audioBuffer = outputAudioCtx.createBuffer(1, pcm.length, 24000);
        audioBuffer.copyToChannel(pcm, 0);
        const bufSource = outputAudioCtx.createBufferSource();
        bufSource.buffer = audioBuffer;
        bufSource.connect(outputAudioCtx.destination);

        const now = outputAudioCtx.currentTime;
        const startAt = Math.max(now, nextStartTime);
        bufSource.start(startAt);
        nextStartTime = startAt + audioBuffer.duration;
        activeSources.push(bufSource);
        bufSource.onended = () => {
          activeSources = activeSources.filter((s) => s !== bufSource);
        };
      }
    } catch {
      // Ignore parse errors
    }
  };

  ws.onerror = () => {
    if (!userInitiatedClose && !reportedError) {
      reportedError = true;
      callbacks.onError('Live voice connection interrupted.');
    }
    cleanup();
  };

  ws.onclose = (event) => {
    if (!userInitiatedClose && !reportedError && event.code !== 1000 && event.code !== 1005) {
      reportedError = true;
      const reason = event.reason ? `: ${event.reason}` : '';
      callbacks.onError(`Live voice closed (code ${event.code})${reason}`);
    }
    cleanup();
  };

  return {
    disconnect: () => {
      userInitiatedClose = true;
      cleanup();
    },
  };
}
