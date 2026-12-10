import { useEffect, useRef, useState } from "react";
import * as native from "./native";
import type { Rendered } from "./native";
import { projectDuration } from "./timeline";
import type { Draft } from "./timeline";

export interface PlaybackSegment {
  media: Rendered;
  start: number;
}

interface PlaybackRun {
  draft: Draft;
  original: boolean;
  end: number;
  current: PlaybackSegment | null;
  next: PlaybackSegment | null;
  queued: Promise<PlaybackSegment | null> | null;
  error: string | null;
}

function release(segment: PlaybackSegment) {
  void native.releasePreview(segment.media).catch(() => undefined);
}

export function usePlayback(projectId: string, onError: (message: string) => void) {
  const [current, setCurrent] = useState<PlaybackSegment | null>(null);
  const [next, setNext] = useState<PlaybackSegment | null>(null);
  const [position, setPosition] = useState<number | null>(null);
  const session = useRef<PlaybackRun | null>(null);
  const pending = useRef<{ id: string; done: Promise<PlaybackSegment | null> } | null>(null);

  useEffect(() => {
    if (current) return () => release(current);
  }, [current]);

  function cancel() {
    const run = session.current;
    session.current = null;
    if (run?.next) release(run.next);
    if (pending.current) void native.cancelRender(pending.current.id).catch(() => undefined);
  }

  useEffect(() => cancel, []);

  function stop() {
    cancel();
    setCurrent(null);
    setNext(null);
    setPosition(null);
  }

  async function settled() {
    await pending.current?.done.catch(() => undefined);
  }

  function render(run: PlaybackRun, start: number, id: string = crypto.randomUUID(), progress = (_percent: number) => {}) {
    const done = native.renderMedia({
      id, projectId, draft: { ...run.draft, positionMs: start }, format: "wav",
      preview: true, original: run.original, destination: null,
    }, progress).then(media => {
      const segment = { media, start };
      if (session.current === run) return segment;
      release(segment);
      return null;
    }).finally(() => {
      if (pending.current?.id === id) pending.current = null;
    });
    pending.current = { id, done };
    return done;
  }

  function playSegment(run: PlaybackRun, segment: PlaybackSegment) {
    run.current = segment;
    run.next = null;
    setNext(null);
    setCurrent(segment);
    setPosition(segment.start);
    const following = segment.start + segment.media.durationMs;
    run.queued = following < run.end ? render(run, following).then(queued => {
      if (session.current !== run) {
        if (queued) release(queued);
        return null;
      }
      run.next = queued;
      setNext(queued);
      return queued;
    }, error => {
      run.error = native.errorMessage(error);
      return null;
    }) : null;
  }

  async function start(draft: Draft, original: boolean, positionMs: number, id: string, progress: (percent: number) => void) {
    await settled();
    const run: PlaybackRun = {
      draft, original, end: projectDuration(draft), current: null, next: null, queued: null, error: null,
    };
    session.current = run;
    const first = await render(run, positionMs, id, progress);
    if (first && session.current === run) playSegment(run, first);
  }

  async function advance(onFinish: (position: number) => void) {
    const run = session.current;
    const last = run?.current;
    if (!run || !last) return;
    const end = last.start + last.media.durationMs;
    setPosition(end);
    const following = await run.queued;
    if (session.current !== run || run.current !== last) return;
    if (following) playSegment(run, following);
    else {
      onFinish(end);
      stop();
      if (run.error) onError(run.error);
    }
  }

  return { current, next, position, setPosition, start, stop, settled, advance };
}
