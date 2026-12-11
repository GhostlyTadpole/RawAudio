import { useCallback, useEffect, useRef, useState } from "react";
import * as native from "./native";
import { projectDuration } from "./timeline";
import type { Draft } from "./timeline";

interface PlaybackSegment {
  buffer: AudioBuffer;
  start: number;
  end: number;
}

interface PlaybackRun {
  draft: Draft;
  original: boolean;
  end: number;
  context: AudioContext;
  abort: AbortController;
  sources: Set<AudioBufferSourceNode>;
  clock: { position: number; at: number; end: number } | null;
  error?: string;
  onFinish: (position: number) => void;
}

export function usePlayback(projectId: string, onError: (message: string) => void) {
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState<number | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const session = useRef<PlaybackRun | null>(null);
  const pending = useRef<{ id: string; done: Promise<PlaybackSegment | null> } | null>(null);

  const readPosition = useCallback(() => {
    const run = session.current;
    const clock = run?.clock;
    return run && clock ? Math.round(Math.min(clock.end, clock.position + Math.max(0, run.context.currentTime - clock.at) * 1000)) : null;
  }, []);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => setPosition(readPosition()), 80);
    return () => window.clearInterval(timer);
  }, [playing, readPosition]);

  function cancel() {
    const run = session.current;
    session.current = null;
    if (!run) return;
    run.abort.abort();
    for (const node of run.sources) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    if (pending.current) void native.cancelRender(pending.current.id).catch(() => undefined);
  }

  useEffect(() => () => {
    cancel();
    void audio.current?.close().catch(() => undefined);
    audio.current = null;
  }, []);

  function stop() {
    cancel();
    setPlaying(false);
    setPosition(null);
  }

  async function settled() {
    await pending.current?.done.catch(() => undefined);
  }

  function render(run: PlaybackRun, start: number, id: string = crypto.randomUUID(), progress = (_percent: number) => {}) {
    const done = native.renderMedia({
      id, projectId, draft: { ...run.draft, positionMs: start }, format: "wav",
      preview: true, original: run.original, destination: null,
    }, progress).then(async media => {
      let bytes: ArrayBuffer;
      try {
        if (session.current !== run) return null;
        const response = await fetch(native.contentUrl(media.path), { signal: run.abort.signal });
        if (!response.ok) throw new Error("无法读取播放片段");
        bytes = await response.arrayBuffer();
      } finally {
        void native.releasePreview(media).catch(() => undefined);
      }
      if (session.current !== run) return null;
      const buffer = await run.context.decodeAudioData(bytes);
      return { buffer, start, end: start + media.durationMs };
    }).finally(() => {
      if (pending.current?.id === id) pending.current = null;
    });
    pending.current = { id, done };
    return done;
  }

  function finish(run: PlaybackRun, position: number) {
    stop();
    run.onFinish(position);
    if (run.error) onError(run.error);
  }

  function queue(run: PlaybackRun, start: number) {
    if (start >= run.end) return;
    void render(run, start).then(segment => {
      if (segment && session.current === run) schedule(run, segment);
    }, error => {
      if (session.current !== run) return;
      run.error = native.errorMessage(error);
      if (!run.sources.size) finish(run, start);
    });
  }

  function schedule(run: PlaybackRun, segment: PlaybackSegment) {
    const { context, clock } = run;
    const expected = clock ? clock.at + (segment.start - clock.position) / 1000 : Infinity;
    const at = Number.isFinite(expected) ? Math.max(context.currentTime, expected) : context.currentTime + 0.03;
    run.clock = clock && at === expected ? { ...clock, end: segment.end } : { position: segment.start, at, end: segment.end };
    const first = !run.sources.size;
    const node = context.createBufferSource();
    node.buffer = segment.buffer;
    node.connect(context.destination);
    run.sources.add(node);
    node.onended = () => {
      node.disconnect();
      run.sources.delete(node);
      if (session.current !== run) return;
      if (segment.end >= run.end || run.error) finish(run, segment.end);
      else if (run.sources.size === 1 && run.clock) queue(run, run.clock.end);
    };
    node.start(at);
    if (first) {
      setPosition(segment.start);
      setPlaying(true);
      queue(run, segment.end);
    }
  }

  async function start(draft: Draft, original: boolean, positionMs: number, id: string, progress: (percent: number) => void,
    onFinish: (position: number) => void) {
    cancel();
    const context = audio.current ??= new AudioContext();
    const run: PlaybackRun = {
      draft, original, context, onFinish, end: projectDuration(draft), abort: new AbortController(), sources: new Set(), clock: null,
    };
    session.current = run;
    try {
      await context.resume();
      await settled();
      if (session.current !== run) return;
      const segment = await render(run, positionMs, id, progress);
      if (segment && session.current === run) schedule(run, segment);
    } catch (error) {
      if (session.current !== run) return;
      stop();
      throw error;
    }
  }

  return { playing, position, readPosition, setPosition, start, stop, settled };
}
