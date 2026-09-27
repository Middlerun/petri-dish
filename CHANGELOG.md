# Changelog

## Unreleased

- **The layout is now worked out from the files, not remembered.** Every clone of a
  repository draws the same map at the same commit, a file that is deleted and restored
  returns to exactly its old place, and the arrangement you see is always the one the
  files imply. Previously the map depended on the order past edits had happened in, so two
  people at the same commit could see different maps and re-packing a directory rearranged
  it. **Re-pack Layout** is gone, because it no longer has anything to do.
- Deleting a file now closes the space it held instead of leaving a gap.
- The solver is about four times faster, so updates land sooner.

- The file you're editing is ringed in the theme's focus colour, so it is plainly the
  selected one when zoomed in, where its halo no longer distinguishes it.
- Hovering a name shows it in full when it has been shortened to fit. Its size and
  opacity don't change.
- Symbolic links are marked with **↪**, hovering one shows what it points at, and clicking
  one whose target is also on the map goes there instead of opening the link.
- **Follow editor** is now a toggle at the top left of the map rather than the
  `petriDish.followActiveEditor` setting.
- An icon for the Marketplace and the extensions list.

## 0.0.1

First release.

- A zoomable, pannable map of the workspace, in the sidebar or an editor tab.
- A layout that stays put as files change, cached between sessions.
- Open files glow, and the file being edited stands out.
- Per-directory shape, colour and texture, saved to `.petri-dish/styles.json`.
- Starred files and directories, whose names stay visible at every zoom level.
- Files drawn as pages with the Explorer's icons, and image files as their images.
- Find on map, and layout changes that ease in rather than jumping.
- Uncommitted changes: added, modified, renamed and deleted files are marked, and a
  deleted file stays on the map, faded and struck through, until the deletion is
  committed.
- Files found through git, or by walking the filesystem where git can't be used.
- Multi-root workspaces.
