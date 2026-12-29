// LeavePulse SDK — "changed, reread" live signals over Server-Sent Events.
//
// A live stream carries no data: an event only says "what you show may be
// stale, ask the normal route again". Access to the data stays with the route
// the screen already calls, so the stream cannot leak anything, and a screen
// replaces its polling timer with one subscription.
//
// One EventSource per URL however many screens listen, a burst of events
// within `settleMs` becomes one reread, a reconnect triggers a reread (signals
// sent while the stream was down are gone), and a stream the browser closed
// for good (a 502 from a proxy during a restart: EventSource retries only
// network errors) is reopened with backoff instead of going quiet forever.
//
// Framework-free: `subscribeLive` returns its unsubscribe, so in Vue a screen
// writes `onScopeDispose(subscribeLive(url, reload))`, in React an effect
// returns it.

export interface LiveOptions {
	/** Events closer together than this are coalesced into one reread. */
	settleMs?: number;
	/** First delay before reopening a closed stream; doubles up to `retryMaxMs`. */
	retryMs?: number;
	retryMaxMs?: number;
	/** Send cookies with the stream (same-site sessions). Default true. */
	withCredentials?: boolean;
}

type EventSourceLike = Pick<
	EventSource,
	"close" | "readyState" | "onopen" | "onmessage" | "onerror"
>;

type EventSourceFactory = (
	url: string,
	init: { withCredentials: boolean },
) => EventSourceLike;

const CLOSED = 2;

let factory: EventSourceFactory = (url, init) => new EventSource(url, init);

/** Replace how streams are opened (tests, non-browser runtimes). */
export function setEventSourceFactory(next: EventSourceFactory): void {
	factory = next;
}

interface Channel {
	source: EventSourceLike | undefined;
	listeners: Set<() => void>;
	settle: ReturnType<typeof setTimeout> | undefined;
	retry: ReturnType<typeof setTimeout> | undefined;
}

const channels = new Map<string, Channel>();
const reconnects = new Set<(url: string) => void>();

/** Called with the URL whenever a live stream comes back after a drop. */
export function onLiveReconnect(listener: (url: string) => void): () => void {
	reconnects.add(listener);
	return () => {
		reconnects.delete(listener);
	};
}

function connect(url: string, options: LiveOptions): Channel {
	const settleMs = options.settleMs ?? 250;
	const retryMs = options.retryMs ?? 5000;
	const retryMaxMs = options.retryMaxMs ?? 60000;
	const channel: Channel = {
		source: undefined,
		listeners: new Set(),
		settle: undefined,
		retry: undefined,
	};
	let opened = false;
	let delay = retryMs;
	const fire = () => {
		clearTimeout(channel.settle);
		channel.settle = setTimeout(() => {
			for (const listener of channel.listeners) listener();
		}, settleMs);
	};
	const open = () => {
		const source = factory(url, {
			withCredentials: options.withCredentials ?? true,
		});
		source.onopen = () => {
			delay = retryMs;
			if (opened) {
				fire();
				for (const listener of reconnects) listener(url);
			}
			opened = true;
		};
		source.onmessage = fire;
		source.onerror = () => {
			if (source.readyState !== CLOSED || channels.get(url) !== channel) return;
			channel.retry = setTimeout(open, delay);
			delay = Math.min(delay * 2, retryMaxMs);
		};
		channel.source = source;
	};
	open();
	return channel;
}

/**
 * Call `onChange` whenever the stream at `url` says its data changed. Returns
 * the unsubscribe; the stream closes when its last listener leaves.
 */
export function subscribeLive(
	url: string,
	onChange: () => void,
	options: LiveOptions = {},
): () => void {
	let channel = channels.get(url);
	if (channel === undefined) {
		channel = connect(url, options);
		channels.set(url, channel);
	}
	const own = channel;
	own.listeners.add(onChange);
	return () => {
		own.listeners.delete(onChange);
		if (own.listeners.size > 0 || channels.get(url) !== own) return;
		own.source?.close();
		clearTimeout(own.settle);
		clearTimeout(own.retry);
		channels.delete(url);
	};
}
