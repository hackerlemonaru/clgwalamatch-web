"use client";

import { Mic, MicOff, PhoneOff, Video, VideoOff, Wifi } from "lucide-react";
import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { Room, RoomEvent, Track, type RemoteTrack } from "livekit-client";
import { haptic } from "@/lib/haptics";

export type CallViewData = {
  id: string;
  kind: "voice" | "video";
  status: "ringing" | "active" | "declined" | "ended" | "missed";
  role: "caller" | "callee";
  partner: { userId: string; name: string; photo: string | null };
  url: string | null;
  token: string | null;
  provider: string | null;
  createdAt: string;
};

function mmss(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * One call, full screen.
 *
 * LiveKit carries the media; this component owns only what the user sees and
 * the two things that can go wrong on a phone: a refused microphone and a
 * project that stops answering. A ring that cannot connect once may retry on
 * the spare project; anything after that is a dropped line, and the call is
 * cut rather than left pretending to be live.
 */
export function CallScreen({
  call,
  onClose,
}: {
  call: CallViewData;
  onClose: (reason?: string) => void;
}) {
  const [phase, setPhase] = useState<"connecting" | "live" | "failed">("connecting");
  const [problem, setProblem] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [cameraOn, setCameraOn] = useState(call.kind === "video");
  const [remotePresent, setRemotePresent] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** Connection coordinates; replaced when the call moves to another project. */
  const [media, setMedia] = useState({ url: call.url, token: call.token });

  const roomRef = useRef<Room | null>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const urlRef = useRef(call.url);
  const endedRef = useRef(false);

  const leave = useCallback(
    (reason?: string) => {
      if (endedRef.current) return;
      endedRef.current = true;
      roomRef.current?.disconnect();
      roomRef.current = null;
      onClose(reason);
    },
    [onClose],
  );

  const hangUp = useCallback(async () => {
    haptic("tap");
    endedRef.current = true;
    roomRef.current?.disconnect();
    roomRef.current = null;
    void fetch(`/api/calls/${call.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "end" }),
    }).catch(() => undefined);
    onClose();
  }, [call.id, onClose]);

  /* Connect, and reconnect if the server hands us a different project. */
  useEffect(() => {
    const url = media.url;
    const token = media.token;
    if (!url || !token) return;

    let cancelled = false;
    const room = new Room({ adaptiveStream: true, dynacast: true });
    roomRef.current = room;
    urlRef.current = url;

    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (track.kind === Track.Kind.Video && remoteVideoRef.current) {
        track.attach(remoteVideoRef.current);
      } else if (track.kind === Track.Kind.Audio) {
        // Creates its own <audio> element on the body; no layout to manage.
        track.attach();
      }
    });
    room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
      track.detach();
    });
    room.on(RoomEvent.ParticipantConnected, () => setRemotePresent(true));
    room.on(RoomEvent.ParticipantDisconnected, () => {
      if (!endedRef.current) leave("The other person left the call.");
    });
    // The line itself died (project paused, key spent, network gone). Cut it.
    room.on(RoomEvent.Disconnected, () => {
      if (!endedRef.current) leave("The call dropped.");
    });

    const start = async () => {
      try {
        await room.connect(url, token);
        if (cancelled) return;
        await room.localParticipant.setMicrophoneEnabled(true);
        if (call.kind === "video") {
          await room.localParticipant.setCameraEnabled(true);
          const publication = room.localParticipant.getTrackPublication(
            Track.Source.Camera,
          );
          if (publication?.videoTrack && localVideoRef.current) {
            publication.videoTrack.attach(localVideoRef.current);
          }
        }
        if (!cancelled) {
          setPhase("live");
          setSwitching(false);
        }
      } catch (error) {
        if (cancelled) return;
        const name = (error as DOMException)?.name;
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
          setProblem("Microphone is blocked. Allow it for this site, then start again.");
          setPhase("failed");
          return;
        }

        // Ask the server what this call looks like now. While it is still
        // ringing the API may move it to the spare project; if it has been
        // ended (or there is nowhere left to go) the call simply stops.
        const response = await fetch(`/api/calls/${call.id}`, {
          cache: "no-store",
        }).catch(() => null);
        const payload = response?.ok
          ? ((await response.json()) as { data?: CallViewData }).data
          : null;

        if (
          !payload ||
          payload.status === "ended" ||
          payload.status === "declined" ||
          payload.status === "missed"
        ) {
          setProblem("The line dropped. Ending the call.");
          void hangUp();
          return;
        }

        if (payload.url && payload.token && payload.url !== urlRef.current) {
          setProblem("Reconnecting on the backup line…");
          setSwitching(true);
          setAttempt((value) => value + 1);
          setMedia({ url: payload.url, token: payload.token });
          return;
        }

        setProblem("Couldn’t connect the call. Try again in a minute.");
        void hangUp();
        return;
      }
    };
    void start();

    return () => {
      cancelled = true;
      room.removeAllListeners();
      void room.disconnect();
    };
  }, [call.id, call.kind, media.url, media.token, attempt, leave, hangUp]);

  /* Ring / answered state and provider moves. */
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const response = await fetch(`/api/calls/${call.id}`, { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json()) as { ok: boolean; data?: CallViewData };
        const next = payload.data;
        if (!next || cancelled) return;

        if (
          next.status === "ended" ||
          next.status === "declined" ||
          next.status === "missed"
        ) {
          leave(
            next.status === "declined"
              ? "Call declined."
              : next.status === "missed"
                ? "No answer."
                : "Call ended.",
          );
          return;
        }
        setRemotePresent((current) => current || next.status === "active");
        // The project carrying this call changed: reconnect to the same room
        // on the other host instead of dropping the two people out of it.
        if (next.url && next.token && next.url !== urlRef.current) {
          urlRef.current = next.url;
          setSwitching(true);
          setPhase("connecting");
          setMedia({ url: next.url, token: next.token });
        }
      } catch {
        // Offline: the ring simply retries on the next tick.
      }
    };
    const timer = window.setInterval(() => void tick(), 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [call.id, leave]);

  /* Talk timer starts when the other person is actually in the room. */
  useEffect(() => {
    if (!remotePresent) return;
    const timer = window.setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [remotePresent]);

  async function toggleMute() {
    haptic("tap");
    const room = roomRef.current;
    const next = !muted;
    setMuted(next);
    await room?.localParticipant.setMicrophoneEnabled(!next).catch(() => undefined);
  }

  async function toggleCamera() {
    haptic("tap");
    const room = roomRef.current;
    const next = !cameraOn;
    setCameraOn(next);
    await room?.localParticipant.setCameraEnabled(next).catch(() => undefined);
    if (next) {
      const publication = room?.localParticipant.getTrackPublication(Track.Source.Camera);
      if (publication?.videoTrack && localVideoRef.current) {
        publication.videoTrack.attach(localVideoRef.current);
      }
    }
  }

  const video = call.kind === "video";

  return (
    <div
      className="fixed inset-0 z-[80] mx-auto flex w-full max-w-[430px] flex-col bg-[#0b0c0e] text-white"
      role="dialog"
      aria-modal="true"
      aria-label={`${video ? "Video" : "Voice"} call with ${call.partner.name}`}
    >
      {/* Remote video fills the screen; voice calls keep the portrait card. */}
      {video ? (
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          className="absolute inset-0 size-full bg-black object-cover"
        />
      ) : null}

      <div
        className="relative flex flex-1 flex-col items-center justify-center gap-4 px-6"
        style={{ paddingTop: "calc(1.5rem + var(--safe-top))" }}
      >
        {!video || !remotePresent ? (
          <>
            <span className="relative size-28 overflow-hidden rounded-full bg-white/8 ring-2 ring-white/15">
              {call.partner.photo ? (
                <Image
                  src={call.partner.photo}
                  alt=""
                  fill
                  sizes="112px"
                  className="object-cover"
                />
              ) : null}
            </span>
            <div className="text-center">
              <p className="text-xl font-extrabold">{call.partner.name}</p>
              <p className="mt-1 text-[12.5px] text-white/60">
                {phase === "connecting"
                  ? "Connecting…"
                  : phase === "failed"
                    ? "Reconnecting…"
                    : remotePresent
                      ? mmss(seconds)
                      : call.role === "caller"
                        ? "Ringing…"
                        : "Joining…"}
              </p>
            </div>
          </>
        ) : null}

        {switching ? (
          <p className="flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-[11px]">
            <Wifi size={12} aria-hidden /> Switching line
          </p>
        ) : null}

        {problem ? (
          <p className="max-w-[30ch] text-center text-[12px] leading-relaxed text-[#ffb4b8]">
            {problem}
          </p>
        ) : null}
      </div>

      {/* Self view, small and out of the way, like every phone call app. */}
      {video ? (
        <video
          ref={localVideoRef}
          autoPlay
          playsInline
          muted
          className="absolute top-4 right-4 z-10 h-36 w-24 rounded-2xl bg-black/60 object-cover ring-1 ring-white/15"
          style={{ marginTop: "var(--safe-top)" }}
        />
      ) : null}

      <div
        className="relative z-10 flex items-center justify-center gap-3 px-6 pb-6"
        style={{ paddingBottom: "calc(2rem + var(--safe-bottom))" }}
      >
        <button
          type="button"
          onClick={() => void toggleMute()}
          aria-pressed={muted}
          aria-label={muted ? "Unmute" : "Mute"}
          className="grid size-14 place-items-center rounded-full bg-white/12 active:scale-95"
        >
          {muted ? <MicOff size={22} aria-hidden /> : <Mic size={22} aria-hidden />}
        </button>

        {video ? (
          <button
            type="button"
            onClick={() => void toggleCamera()}
            aria-pressed={!cameraOn}
            aria-label={cameraOn ? "Turn camera off" : "Turn camera on"}
            className="grid size-14 place-items-center rounded-full bg-white/12 active:scale-95"
          >
            {cameraOn ? (
              <Video size={22} aria-hidden />
            ) : (
              <VideoOff size={22} aria-hidden />
            )}
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => void hangUp()}
          aria-label="End call"
          className="grid size-16 place-items-center rounded-full bg-[#e5484d] text-white active:scale-95"
        >
          <PhoneOff size={24} aria-hidden />
        </button>
      </div>
    </div>
  );
}
