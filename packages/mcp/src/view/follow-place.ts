/**
 * Brings the place of a click on pull requests into view as the direct result of the press that
 * made the click, and never against the person (design section 5.5).
 *
 * What came of a press stands last in the pull request part, which on a phone with a long list is
 * below the edge of the screen. The place is brought into view once the press and its double tap
 * are over ({@link PRESS_MS}), and again when its words change, and only while the person has done
 * nothing since. Following ends for good at the first of these:
 *
 * - a press, a key, an input or a change of the focus after {@link PRESS_MS};
 * - a scroll of the page or of a part of it that this module did not make, however it was made: a
 *   scroll event in the card's own document, a wheel, a finger that moves (within
 *   {@link PRESS_MS}, one that moves more than {@link SLOP_PX}: the second tap of a double tap
 *   wobbles), or, for a host page that scrolls around the card's frame, a move of the card that
 *   the frame can see (`IntersectionObserver`), or the place no longer standing where it was left;
 * - {@link FOLLOW_MS} after the press;
 * - the place showing something else, or the person leaving the session.
 *
 * Nothing starts it again but a new press. It never takes the focus.
 */

/** The press and its double tap: what comes in this time after the press is part of it. */
export const PRESS_MS = 450;
/** After this long the place is not brought into view any more: the person is elsewhere. */
export const FOLLOW_MS = 5_000;
/**
 * How far a finger may move from where it touched, within PRESS_MS of the press, and still be a
 * tap: a browser starts a scroll only after about this much.
 */
export const SLOP_PX = 10;
/** The scroll events and moves that follow a scroll of this module's own. */
const OWN_MS = 300;

export interface PlaceFollowerOptions {
  /** The card: a move of it on the screen that this module did not make ends following. */
  card: HTMLElement;
  /** The log, whose scroll to its end is the card's own (new rows). */
  log: HTMLElement;
  /** The place, when it shows this click of this session now; else null. */
  placeFor(sessionId: string, clickId: string): HTMLElement | null;
  /** The place's words now. */
  wordsOf(): string;
  now?: () => number;
}

interface Following {
  readonly sessionId: string;
  readonly clickId: string;
  readonly pressedAt: number;
  said: string;
  /** The place was brought into view at least once. */
  brought: boolean;
}

export class PlaceFollower {
  private f: Following | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ownUntil = Number.NEGATIVE_INFINITY;
  /** Where the visible part of the card began at the last look, in the frame's own pixels. */
  private cardTop: number | null = null;
  /** Whether the top of the place was in view at the last look. */
  private placeTopShown = false;
  private readonly placeSeen = new IntersectionObserver(
    (entries) => {
      const e = entries.at(-1);
      if (e) {
        this.placeTopShown =
          e.isIntersecting && Math.abs(e.intersectionRect.top - e.boundingClientRect.top) < 1;
      }
    },
    { threshold: steps() },
  );
  private watched: HTMLElement | null = null;
  private readonly opts: PlaceFollowerOptions;
  private readonly now: () => number;

  constructor(doc: Document, opts: PlaceFollowerOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => performance.now());
    const afterPress = (e: Event) => {
      if (!this.f || (e instanceof KeyboardEvent && e.repeat)) {
        return;
      }
      if (this.now() - this.f.pressedAt > PRESS_MS) {
        this.stop();
      }
    };
    for (const type of ["pointerdown", "keydown", "input", "focusin", "focusout"]) {
      doc.addEventListener(type, afterPress, { capture: true, passive: true });
    }
    doc.addEventListener("wheel", () => this.stop(), { capture: true, passive: true });
    // Where each finger touched, so that a move can be told from the wobble of a tap.
    const touched = new Map<number, { x: number; y: number }>();
    doc.addEventListener(
      "touchstart",
      (e) => {
        for (const t of Array.from(e.changedTouches)) {
          touched.set(t.identifier, { x: t.clientX, y: t.clientY });
        }
      },
      { capture: true, passive: true },
    );
    for (const type of ["touchend", "touchcancel"]) {
      doc.addEventListener(
        type,
        (e) => {
          for (const t of Array.from((e as TouchEvent).changedTouches)) {
            touched.delete(t.identifier);
          }
        },
        { capture: true, passive: true },
      );
    }
    doc.addEventListener(
      "touchmove",
      (e) => {
        if (!this.f) {
          return;
        }
        const inPress = this.now() - this.f.pressedAt <= PRESS_MS;
        const wobble = Array.from(e.changedTouches).every((t) => {
          const from = touched.get(t.identifier);
          return (
            from !== undefined && Math.hypot(t.clientX - from.x, t.clientY - from.y) <= SLOP_PX
          );
        });
        if (!(inPress && wobble)) {
          this.stop();
        }
      },
      { capture: true, passive: true },
    );
    doc.addEventListener(
      "scroll",
      (e) => {
        if (!this.f || this.now() < this.ownUntil) {
          return;
        }
        // The log scrolls itself to its end when rows come: that is the card's own.
        const log = this.opts.log;
        if (e.target === log && log.scrollHeight - log.scrollTop - log.clientHeight < 24) {
          return;
        }
        this.stop();
      },
      { capture: true, passive: true },
    );
    // A host page that scrolls around the frame sends no event into it, but the part of the card
    // that is on the screen moves.
    new IntersectionObserver(
      (entries) => {
        const e = entries.at(-1);
        if (!e) {
          return;
        }
        const top = e.isIntersecting ? e.intersectionRect.top : null;
        const moved =
          this.cardTop === null || top === null
            ? this.cardTop !== top
            : Math.abs(top - this.cardTop) > 1;
        this.cardTop = top;
        if (moved && this.f && this.now() >= this.ownUntil) {
          this.stop();
        }
      },
      { threshold: steps() },
    ).observe(opts.card);
  }

  /** A press on pull requests made this click. Following starts anew for it. */
  start(sessionId: string, clickId: string): void {
    this.stop();
    this.f = { sessionId, clickId, pressedAt: this.now(), said: "", brought: false };
    this.update();
  }

  /** Following ends for good. */
  stop(): void {
    this.f = null;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The card was drawn: bring the place into view if its words changed and following goes on. */
  update(): void {
    const f = this.f;
    if (!f) {
      return;
    }
    const place = this.opts.placeFor(f.sessionId, f.clickId);
    if (!place || this.now() - f.pressedAt > FOLLOW_MS) {
      this.stop();
      return;
    }
    if (this.watched !== place) {
      this.placeSeen.disconnect();
      this.placeSeen.observe(place);
      this.watched = place;
    }
    const said = this.opts.wordsOf();
    if (said === f.said) {
      return;
    }
    f.said = said;
    clearTimeout(this.timer);
    const bring = () => {
      this.timer = undefined;
      const now = this.now();
      if (this.f !== f) {
        return;
      }
      const wait = f.pressedAt + PRESS_MS - now;
      if (wait > 0) {
        this.timer = setTimeout(bring, wait);
        return;
      }
      const shown = this.opts.placeFor(f.sessionId, f.clickId);
      // Once brought into view, a place whose top is out of view was moved by someone else.
      if (!shown || now - f.pressedAt > FOLLOW_MS || (f.brought && !this.placeTopShown)) {
        this.stop();
        return;
      }
      f.brought = true;
      this.ownUntil = now + OWN_MS;
      shown.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    bring();
  }
}

/** Thresholds of one percent: a move of the card or of the place is seen. */
function steps(): number[] {
  return Array.from({ length: 101 }, (_, i) => i / 100);
}
