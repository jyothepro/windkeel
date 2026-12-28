"use client";

import { useEffect, useRef, useState } from "react";
import { finalTranscript, type SpeechResultLike } from "../lib/dictation.ts";

interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { resultIndex: number; results: ArrayLike<SpeechResultLike> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type RecognitionConstructor = new () => Recognition;

function recognitionClass(): RecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function DictationButton({ onTranscript, className = "oq-button oq-button--ghost oq-button--sm" }: { onTranscript: (text: string) => void; className?: string }) {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const recognition = useRef<Recognition | null>(null);
  const deliver = useRef(onTranscript);
  deliver.current = onTranscript;

  useEffect(() => {
    setSupported(recognitionClass() !== null);
    return () => recognition.current?.stop();
  }, []);

  if (!supported) return null;

  const toggle = () => {
    if (listening) {
      recognition.current?.stop();
      return;
    }
    const Klass = recognitionClass();
    if (!Klass) return;
    const r = new Klass();
    r.continuous = true;
    r.interimResults = false;
    r.lang = navigator.language || "en-US";
    r.onresult = (event) => {
      const text = finalTranscript(event.results, event.resultIndex);
      if (text.trim()) deliver.current(text);
    };
    r.onerror = (event) => setProblem(event.error === "not-allowed" ? "The browser blocked the microphone." : `Dictation stopped: ${event.error}.`);
    r.onend = () => setListening(false);
    recognition.current = r;
    setProblem(null);
    setListening(true);
    r.start();
  };

  return (
    <>
      <button type="button" className={className} aria-pressed={listening} onClick={toggle} title={listening ? "Stop dictating" : "Dictate with your browser's speech recognition. Some browsers, Chrome among them, send the audio to their own speech service."}>
        {listening ? "● Stop" : "Dictate"}
      </button>
      {problem ? (
        <span className="console-meta" role="status">
          {problem}
        </span>
      ) : null}
    </>
  );
}
