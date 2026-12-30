// The example films the start screen lists (ADR 0204). A film is what the user
// picks; its two packs (the finished project and the materials) are the
// example ids main downloads. The preview frames ship with the app, so the
// list shows a picture before anything is downloaded.
import type { ExampleId } from "../ipc";

export type ExampleFilmKey = "threads";

export interface ExampleFilm {
  key: ExampleFilmKey;
  /// The film's title, a name in every language.
  title: string;
  finished: ExampleId;
  materials: ExampleId;
  /// "m:ss", as the Recent list's meta column shows it.
  duration: string;
  /// The picture's shape, as the monitor's corner names it.
  aspect: string;
  /// Frames under `public/`, in film order.
  frames: readonly string[];
  /// The frame shown at rest.
  poster: number;
  /// How many steps the materials copy's walkthrough has, for the row's
  /// "Step n of N".
  walkthroughSteps: number;
  /// i18n keys: the row's second line, then what it teaches and what it takes,
  /// shown under a lone row and in its dialog.
  subtitleKey: string;
  detailKey: string;
  metaKey: string;
}

const threadsFrames = Array.from({ length: 9 }, (_, i) => `./examples/threads/${String(i + 1).padStart(2, "0")}.webp`);

export const EXAMPLE_FILMS: readonly ExampleFilm[] = [
  {
    key: "threads",
    title: "Threads",
    finished: "threads-finished",
    materials: "threads-materials",
    duration: "1:00",
    aspect: "2.39:1",
    frames: threadsFrames,
    // The title card.
    poster: 2,
    walkthroughSteps: 10,
    subtitleKey: "examples.threads_subtitle",
    detailKey: "examples.threads_detail",
    metaKey: "examples.threads_meta",
  },
];

export function exampleFilm(key: ExampleFilmKey): ExampleFilm {
  const film = EXAMPLE_FILMS.find((f) => f.key === key);
  if (!film) throw new Error(`Unknown example film ${key}`);
  return film;
}
