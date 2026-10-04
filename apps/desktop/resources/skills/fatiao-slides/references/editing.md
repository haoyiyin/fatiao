# Editing — restyle / swap / pages (single-page surgery)

Redrawing a whole slides to change one page is the expensive mistake this file exists
to prevent. Once a deck is written, the three commands below change exactly the part
you name: the theme, one page, or the page set. Everything else is copied through
byte-for-byte.

```
write pages → deck.check → edit (write/edit) → deck.check
            → deck.render → deck.finalize → artifact.import
```

**The `restyle` / `swap` / `pages` actions are not part of tonight's tool surface.** They exist
in the dev/CI Python oracle described below so the behaviour is documented; the product path has
no tool for them yet. When the user asks for one, say the edit action is not available and
hand-build the change with `write`/`edit` (then re-run the gate chain), instead of calling a shell
or the oracle. Re-run `deck.check` after every edit — it is the same static gate the fresh deck had
to pass, so an edit cannot ship something the original build would have rejected.

---

## 1. Commands (dev/CI oracle)

```sh
# whole-deck theme change (content is not touched)
deck.py restyle deck.html --theme aurora --out deck-aurora.html
deck.py restyle --list                       # print the theme ids

# replace one page with a family skeleton, migrating text by data-slot
deck.py swap deck.html --slide 3 --family chart-bars --out deck-swapped.html

# page set: move / delete / insert (data-page is renumbered continuously)
deck.py pages deck.html --move 1:3 --out deck-moved.html
deck.py pages deck.html --delete 2 --out deck-short.html
deck.py pages deck.html --insert 3 --family chart-bars --out deck-long.html
```

`--out PATH` writes there. Without `--out` the output is a sibling of the input
(`deck.restyle.html`, `deck.swap.html`, `deck.pages.html`), so the input is never
overwritten by accident; pass `--in-place` when you really want to replace it. Every
write is atomic (a sibling temp file, then rename) and prints
`wrote <path> (<bytes>)`.

## 2. When to use which

| You want to… | Use | What is protected |
|---|---|---|
| change the look of the whole deck | `restyle --theme <id>` | page content, structure, page numbers, any custom CSS after the theme block |
| change one page's layout/vocabulary | `swap --slide N --family <slug>` | all other pages; matching `data-slot` text is carried over |
| fix ordering / add or drop a page | `pages --move/--delete/--insert` | the untouched pages, in place |

Prefer editing over regenerating: a regenerate loses every hand-written sentence,
chart value and image the deck already carries. `restyle`, `swap` and `pages` are the
cheap, reviewable edits; go back to `scaffold` only when the outline itself is wrong.

## 3. restyle

Replaces the **theme span** inside the head `<style>` block — the CSS between the
`/* theme: <id> */` marker and the end of that theme file. The body is copied
unchanged, so every page, page number and `data-slot` value is byte-identical. If you
had custom CSS *after* the theme block it is also preserved. A deck whose style block
carries no theme marker is refused (see §5) rather than rewritten blindly.

Use `deck.py restyle --list` (or the theme catalog) to see the ids; an unknown id is a
coded error listing the valid ones.

## 4. swap

Extracts the target page's `<section>`, replaces it with the `<slug>` family skeleton,
then copies text **by `data-slot` name**: a source slot that the new family also
exposes carries its text over, everything else stops at the skeleton.

Migration is reported, never silent:

* `swap: migrated N slot(s) into slide K` on stderr;
* one line per source slot that could not land — `swap: dropped slot 'x' (N chars): …`
  — so a field the new family has no home for is visible before you ship.

Only text migrates. An image or other non-text `data-slot` element is reported as
`dropped non-text slot '<id>' (swap migrates text only)`. A source page that carries no
`data-slot` fields at all cannot be migrated — the run says so
(`slide K has no data-slot fields; nothing could be migrated`) rather than replacing it
quietly. If the two families share no slot ids, every field is listed as dropped — that
is the signal to pick a family with a compatible vocabulary, or to copy the copy across
by hand.

`--slide` is 1-based; out of range is a coded error.

## 5. pages

Operates on the top-level `<section class="slide">` pages, renumbering `data-page`
1…N afterwards so there is never a gap. Exactly one of `--move F:T` / `--delete N` /
`--insert N` is required; `--insert` also needs `--family <slug>`.

* `--move F:T` moves page F to position T (`1:3` puts the first page third).
* `--delete N` removes page N; deleting the only page is refused.
* `--insert N --family <slug>` inserts a fresh skeleton at position N.

A page whose slide sections are separated by non-whitespace markup is refused, because
reordering would silently move that markup. `--delete`/`--move`/`--insert` bounds are
coded errors, not tracebacks.

## 6. Errors

Failures print one line: `deck.py <cmd>: <CODE>: <sentence>`.

| code | meaning |
|---|---|
| `E_USAGE` | missing/conflicting argument (e.g. `--insert` without `--family`) |
| `E_DECK_READ` | input missing or not UTF-8 |
| `E_DECK_WRITE` | output cannot be written (or lands inside the skill folder) |
| `E_THEME_UNKNOWN` | `--theme` names no theme (`--list` prints them) |
| `E_DECK_NO_THEME_BLOCK` | `restyle` found no `/* theme: … */` span to replace |
| `E_FAMILY_UNKNOWN` | `--family`/`--layout` names no single-page family |
| `E_SLIDE_RANGE` | a page number is outside the deck |
| `E_LAST_PAGE` | `--delete` would remove the only page |
| `E_DECK_LAYOUT` | markup the rewrite cannot address (sections inside a section, content between pages) |

After any edit, run `deck.check <out>` and then the render gate
(`references/review.md`) exactly as for a freshly built deck.
