export function appendTranscript(existing: string, transcript: string): string {
  const spoken = transcript.replace(/\s+/g, " ").trim();
  if (spoken === "") return existing;
  if (existing === "") return spoken;
  const joiner = /\s$/.test(existing) ? "" : " ";
  return `${existing}${joiner}${spoken}`;
}

export interface SpeechResultLike {
  isFinal: boolean;
  0: { transcript: string };
}

export function finalTranscript(results: ArrayLike<SpeechResultLike>, from: number): string {
  const parts: string[] = [];
  for (let i = from; i < results.length; i += 1) {
    const result = results[i]!;
    if (result.isFinal) parts.push(result[0].transcript);
  }
  return parts.join(" ");
}
