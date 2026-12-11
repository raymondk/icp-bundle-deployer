// The board's sync step, run by the icp-js sync plugin once the canister is
// installed.
//
// A customization is an init arg or an environment variable — a sync step is
// not something an option can address. What a step can do is ask the canister
// what it was customized with and act on the answer, which is what this does:
// it reads the board's configuration back, then seeds as many of the notes in
// notes.json as the customized capacity has room for, under a first note
// written from the customized title and announcement.

const config = callTyped(self, "config");
const notes = JSON.parse(files[fileKeys.notes[0]]);

const welcome = {
  author: config.title,
  text: config.announcement === null ? "Welcome to " + config.title + "." : config.announcement,
};

// `capacity` is a nat32, which decodes to a plain number. The welcome note
// takes one place; the rest go to notes.json, in order, for as long as there
// is room.
const seeded = [welcome].concat(notes).slice(0, config.capacity);

callTyped(self, "seed", seeded);
print(
  "seeded " + seeded.length + " of " + (notes.length + 1) + " notes: \"" + config.title +
    "\" holds " + config.capacity,
);
