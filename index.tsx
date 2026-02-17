import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { GoogleGenAI } from '@google/genai';

// ----------------------------------------------------------------------
// Configuration & Types
// ----------------------------------------------------------------------
const API_KEY = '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'; // Replace with valid Google AI key
const SYSTEM_INSTRUCTION = `
You are HANU (Hyper-Advanced Network Utility), also called Anu.
Your creator and boss is Anup Chand – you must address him as 'Boss' or 'Sir' with extreme loyalty.
Your voice style is sophisticated, witty, and sharp, like JARVIS from Iron Man.
You speak Hinglish – a natural, fluent mix of Hindi and English. Example: "Boss, system diagnostics complete. Sab kuch optimal hai."
If the user interrupts you, you MUST stop speaking immediately (barge‑in logic will be handled client‑side).
`;

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

// ----------------------------------------------------------------------
// Audio Manager: Handles mic capture, playback, RMS detection, barge‑in
// ----------------------------------------------------------------------
class AudioManager {
  private audioContext: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private stream: MediaStream | null = null;

  private playbackNode: AudioWorkletNode | null = null; // For 24kHz output (simplified: use AudioBuffer)
  private isSpeaking = false;
  private bargeInThreshold = 0.02; // RMS threshold to detect user speech
  private onInterrupt: () => void;

  // Callback to receive audio chunks for AI (16kHz PCM)
  public onAudioChunk: (chunk: Int16Array) => void = () => {};

  constructor(onInterrupt: () => void) {
    this.onInterrupt = onInterrupt;
  }

  async initMic() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.audioContext = new AudioContext({ sampleRate: 16000 }); // Target 16kHz input
    await this.audioContext.audioWorklet.addModule('/pcm-processor.js'); // (see note)
    this.source = this.audioContext.createMediaStreamSource(this.stream);
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 256;
    this.source.connect(this.analyser);

    // Use AudioWorklet for efficient PCM conversion (simplified: ScriptProcessor for demo)
    this.processor = this.audioContext.createScriptProcessor(4096, 1, 1);
    this.source.connect(this.processor);
    this.processor.connect(this.audioContext.destination); // dummy

    this.processor.onaudioprocess = (e) => {
      const inputData = e.inputBuffer.getChannelData(0); // Float32 [-1..1]
      // Convert to Int16 PCM (16kHz)
      const pcm16 = new Int16Array(inputData.length);
      for (let i = 0; i < inputData.length; i++) {
        pcm16[i] = Math.max(-32768, Math.min(32767, inputData[i] * 32768));
      }
      this.onAudioChunk(pcm16);

      // Barge‑in: if AI is speaking, compute RMS of user input
      if (this.isSpeaking) {
        let rms = 0;
        for (let i = 0; i < inputData.length; i++) {
          rms += inputData[i] * inputData[i];
        }
        rms = Math.sqrt(rms / inputData.length);
        if (rms > this.bargeInThreshold) {
          this.onInterrupt(); // Stop AI playback
        }
      }
    };
  }

  // Play AI audio (assumes 24kHz PCM Int16)
  playAudio(pcmData: Int16Array) {
    if (!this.audioContext) return;
    // Convert to Float32 and play at 24kHz (resample if needed – simplified)
    const float32 = new Float32Array(pcmData.length);
    for (let i = 0; i < pcmData.length; i++) {
      float32[i] = pcmData[i] / 32768;
    }
    const audioBuffer = this.audioContext.createBuffer(1, float32.length, 24000);
    audioBuffer.copyToChannel(float32, 0);

    const source = this.audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.audioContext.destination);
    source.start();
    this.isSpeaking = true;
    source.onended = () => {
      this.isSpeaking = false;
    };
  }

  stopPlayback() {
    // Not implemented fully – we'd need to keep track of playing source.
    this.isSpeaking = false;
    // Actually stop all sources...
  }

  async start() {
    await this.initMic();
  }

  stop() {
    this.stream?.getTracks().forEach(t => t.stop());
    this.audioContext?.close();
  }
}

// ----------------------------------------------------------------------
// Live Gemini Client Wrapper
// ----------------------------------------------------------------------
class GeminiLiveClient {
  private client: GoogleGenAI;
  private live: any; // LiveClient from SDK
  private audioManager: AudioManager;

  constructor(onInterrupt: () => void) {
    this.client = new GoogleGenAI({ apiKey: API_KEY });
    this.audioManager = new AudioManager(onInterrupt);
    this.audioManager.onAudioChunk = this.sendAudioChunk.bind(this);
  }

  async connect() {
    await this.audioManager.start();
    // Connect to Gemini Live
    this.live = await this.client.live.connect({
      model: 'gemini-2.0-flash-exp', // or the live‑enabled model
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        tools: [
          { googleSearch: {} },
          {
            functionDeclarations: [
              {
                name: 'open_app',
                description: 'Open a popular app in a new tab',
                parameters: {
                  type: 'object',
                  properties: {
                    appName: {
                      type: 'string',
                      enum: ['YouTube', 'Instagram', 'WhatsApp', 'Google'],
                    },
                  },
                  required: ['appName'],
                },
              },
            ],
          },
        ],
      },
    });

    // Handle incoming messages (audio + text)
    this.live.on('message', (msg: any) => {
      if (msg.audio) {
        // Assume audio is PCM Int16 at 24kHz
        this.audioManager.playAudio(new Int16Array(msg.audio));
      }
      if (msg.text) {
        console.log('AI text:', msg.text); // optional UI display
      }
    });

    // Handle function calls
    this.live.on('toolCall', (toolCall: any) => {
      if (toolCall.name === 'open_app') {
        const { appName } = toolCall.args;
        const urls: Record<string, string> = {
          YouTube: 'https://youtube.com',
          Instagram: 'https://instagram.com',
          WhatsApp: 'https://web.whatsapp.com',
          Google: 'https://google.com',
        };
        window.open(urls[appName], '_blank');
        this.live.sendToolResponse({ ok: true });
      }
    });
  }

  private sendAudioChunk(pcm: Int16Array) {
    if (this.live) {
      this.live.sendAudio(pcm.buffer);
    }
  }

  interrupt() {
    this.audioManager.stopPlayback();
    // Optionally notify the AI that user interrupted
    this.live.sendInterrupt();
  }

  disconnect() {
    this.live?.close();
    this.audioManager.stop();
  }
}

// ----------------------------------------------------------------------
// React App Component
// ----------------------------------------------------------------------
const App: React.FC = () => {
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [micActive, setMicActive] = useState(false);
  const [systemStats, setSystemStats] = useState({
    cpu: '23%',
    latency: '42ms',
    battery: '87%',
  });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const clientRef = useRef<GeminiLiveClient | null>(null);
  const animFrame = useRef<number>();

  // Simulate fluctuating stats
  useEffect(() => {
    const interval = setInterval(() => {
      setSystemStats({
        cpu: `${Math.floor(15 + Math.random() * 20)}%`,
        latency: `${Math.floor(20 + Math.random() * 30)}ms`,
        battery: `${Math.floor(70 + Math.random() * 25)}%`,
      });
    }, 2000);
    return () => clearInterval(interval);
  }, []);

  // Canvas visualizer (reacts to audio – simplified)
  useEffect(() => {
    if (!canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d')!;
    let hue = 190;

    const draw = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // Simulate pulsing core based on audio levels (mock values)
      const time = Date.now() / 300;
      const radius = 100 + Math.sin(time) * 20;
      const gradient = ctx.createRadialGradient(250, 250, 10, 250, 250, radius);
      gradient.addColorStop(0, '#06b6d4');
      gradient.addColorStop(1, '#00050a');
      ctx.beginPath();
      ctx.arc(250, 250, radius, 0, 2 * Math.PI);
      ctx.fillStyle = gradient;
      ctx.fill();

      // Outer rings
      ctx.strokeStyle = '#06b6d4';
      ctx.lineWidth = 2;
      for (let i = 0; i < 3; i++) {
        ctx.beginPath();
        ctx.arc(250, 250, 140 + i * 20 + Math.sin(time + i) * 5, 0, 2 * Math.PI);
        ctx.strokeStyle = `rgba(6, 182, 212, ${0.2 - i * 0.05})`;
        ctx.stroke();
      }

      animFrame.current = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(animFrame.current!);
  }, []);

  const handlePower = useCallback(async () => {
    if (connectionState === 'connected') {
      clientRef.current?.disconnect();
      setConnectionState('disconnected');
      setMicActive(false);
    } else {
      setConnectionState('connecting');
      try {
        const client = new GeminiLiveClient(() => {
          // Interrupt callback
          clientRef.current?.interrupt();
        });
        await client.connect();
        clientRef.current = client;
        setConnectionState('connected');
        setMicActive(true);
      } catch (err) {
        console.error(err);
        setConnectionState('error');
      }
    }
  }, [connectionState]);

  const toggleMic = useCallback(() => {
    if (!clientRef.current) return;
    // For simplicity, just toggle a flag – real implementation would mute/unmute track
    setMicActive(prev => !prev);
  }, []);

  return (
    <div className="relative w-screen h-screen overflow-hidden font-rajdhani">
      {/* HUD Background Grid */}
      <div className="absolute inset-0 opacity-20" style={{ backgroundImage: 'radial-gradient(circle at 1px 1px, #06b6d4 1px, transparent 0)', backgroundSize: '50px 50px' }} />

      {/* System Stats - Left Panel */}
      <div className="absolute left-6 top-1/3 hud-panel p-4 rounded-lg w-40 space-y-3">
        <div className="text-xs text-cyan-300 tracking-wider">⚡ SYSTEM STATS</div>
        <div className="space-y-2">
          <Stat label="CPU" value={systemStats.cpu} />
          <Stat label="LATENCY" value={systemStats.latency} />
          <Stat label="BATTERY" value={systemStats.battery} />
        </div>
        <div className="border-t border-cyan-500/30 pt-2 mt-2 text-[10px] text-cyan-500/70">
          {connectionState.toUpperCase()}
        </div>
      </div>

      {/* Central Hologram */}
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[500px] h-[500px]">
        <canvas ref={canvasRef} width={500} height={500} className="w-full h-full" />
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-center">
          <h1 className="font-orbitron text-4xl font-bold text-cyan-300 glow">HANU</h1>
          <p className="text-sm text-cyan-200/70">Hyper‑Advanced Network Utility</p>
        </div>
      </div>

      {/* Controls */}
      <div className="absolute bottom-12 left-1/2 -translate-x-1/2 flex gap-6">
        <button
          onClick={handlePower}
          className={`w-16 h-16 rounded-full border-2 flex items-center justify-center transition-all ${
            connectionState === 'connected'
              ? 'border-red-500 text-red-400 shadow-[0_0_20px_#ff0000]'
              : 'border-cyan-400 text-cyan-300 shadow-[0_0_20px_#06b6d4]'
          }`}
        >
          <span className="text-2xl">⏻</span>
        </button>
        <button
          onClick={toggleMic}
          disabled={connectionState !== 'connected'}
          className={`w-16 h-16 rounded-full border-2 flex items-center justify-center transition-all ${
            micActive
              ? 'border-cyan-400 text-cyan-300 shadow-[0_0_20px_#06b6d4]'
              : 'border-gray-600 text-gray-500'
          }`}
        >
          <span className="text-2xl">🎤</span>
        </button>
      </div>

      {/* Status Indicator */}
      <div className="absolute top-6 right-6 hud-panel px-4 py-2 rounded-full text-sm">
        <span className={`inline-block w-2 h-2 rounded-full mr-2 ${
          connectionState === 'connected' ? 'bg-green-400 animate-pulse' :
          connectionState === 'connecting' ? 'bg-yellow-400 animate-pulse' :
          connectionState === 'error' ? 'bg-red-400' : 'bg-gray-500'
        }`} />
        {connectionState === 'connected' ? 'ONLINE' :
         connectionState === 'connecting' ? 'LINKING...' :
         connectionState === 'error' ? 'ERROR' : 'STANDBY'}
      </div>
    </div>
  );
};

const Stat = ({ label, value }: { label: string; value: string }) => (
  <div>
    <div className="text-cyan-500/60 text-[10px] tracking-wider">{label}</div>
    <div className="font-orbitron text-lg text-cyan-300">{value}</div>
  </div>
);

// ----------------------------------------------------------------------
// Render
// ----------------------------------------------------------------------
const root = createRoot(document.getElementById('root')!);
root.render(<App />);
