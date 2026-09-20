# Changelog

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
