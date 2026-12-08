// The app's side of the reader frame (DES-0002, Reader adapters and rule 7): it speaks the message protocol to the adapter that
// runs inside the frame. It accepts a message only when it comes from the frame's own window on the content origin
// (`http://localhost:<port>`, or in the hosted demo the origin of the grant's frame URL, T-0070), reads it strictly (frame-protocol.ts) and posts only to that origin. Nothing it sends carries a
// session, a token, a path or book text (rule 8).
import type { AppToFrameMessage, FrameToAppMessage } from '../../lib/contracts.ts';
import { contentOrigin, isFromPeer, readFrameMessage } from './frame-protocol.ts';

export type FrameProxy = {
  send(message: AppToFrameMessage): void;
  dispose(): void;
};

/** Listens on `target` (the app's window) for messages from `frame`'s window; `port` is the runtime's, shared by both origins. */
export function createFrameProxy({
  target,
  frame,
  port,
  origin: frameOrigin,
  onMessage,
}: {
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  frame: { contentWindow: Pick<Window, 'postMessage'> | null };
  port: string;
  /** The content origin, taken from the grant's `frame_url`; `http://localhost:<port>` when not given. */
  origin?: string;
  onMessage: (message: FrameToAppMessage) => void;
}): FrameProxy {
  const origin = frameOrigin ?? contentOrigin(port);
  let disposed = false;
  const listener = (event: MessageEvent): void => {
    if (disposed || !isFromPeer(event, origin, frame.contentWindow)) return;
    const message = readFrameMessage(event.data);
    if (message !== null) onMessage(message);
  };
  target.addEventListener('message', listener as EventListener);
  return {
    send(message) {
      if (!disposed) frame.contentWindow?.postMessage(message, origin);
    },
    dispose() {
      disposed = true;
      target.removeEventListener('message', listener as EventListener);
    },
  };
}
