import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Chat, usePrivateChat } from "./private-chat.js";
import { Icon } from "../topic.js";

type Props = {
  chat: Chat;
  personal: ReturnType<typeof usePrivateChat>;
  open: () => void;
  capture?: boolean;
  cancelCapture?: () => void;
};

export function TodayComposer({ chat, personal, open, capture = false, cancelCapture }: Props) {
  const [text, type] = useState("");
  const [starting, wait] = useState(false);
  const [submitted, submit] = useState(false);
  const submitting = useRef(false);
  const [error, fail] = useState(false);
  const fresh = !chat.topic && !chat.turns.length && !chat.earlier?.length && !chat.draft &&
    !chat.conversations?.some(row => row.id === chat.id) && !personal.text && !personal.pending && !personal.failed;

  function start(value: string) {
    type(value);
    if (starting || !value) return;
    fail(false);
    wait(true);
    if (!fresh) void personal.run({ action: "new" }).catch(() => { submitting.current = false; wait(false); submit(false); fail(true); });
  }

  useLayoutEffect(() => {
    if (!starting || !fresh) return;
    personal.edit(text);
    if (submitted) void personal.submit(text);
    open();
  }, [starting, fresh, text, submitted]);

  return <div class="composer">
    {error && <small role="alert">Couldn’t open a new chat. Check your draft and try again.</small>}
    <form autoComplete="off" onSubmit={event => {
      event.preventDefault();
      if (text.trim() && !submitting.current) { submitting.current = true; submit(true); start(text); }
    }}>
      <div class="message-input">
        <input aria-label="Message Sam" placeholder="Ask Sam…" value={text} readOnly={submitted} maxLength={1024}
          onInput={event => capture ? type(event.currentTarget.value) : start(event.currentTarget.value)} />
        <button class="send" disabled={submitted || !text.trim()} aria-label="Send message"><Icon name="arrow-up" /></button>
      </div>
    </form>
    {capture && <button type="button" disabled={submitted} onClick={cancelCapture}>Cancel capture</button>}
  </div>;
}
