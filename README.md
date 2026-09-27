# Petri Dish

A zoomable, pannable map of your codebase. A file explorer for visual thinkers.

![Screenshot](/media/screenshot1.png)

Every directory is a circle that contains the circles of everything inside it, and each
circle's area follows the bytes it holds. The large parts of the codebase are large on the
map, and you can scroll from the whole repository down to a single file. Files you have
open glow, so you can see where you're working.

The map stays still. Once a directory has a place on the map, it keeps it. Editing,
adding and deleting files moves little beyond the directory they're in, so the layout is
something you can learn, like the streets of a city you know.

## Getting started

Click the **Petri Dish** icon in the Activity Bar to open the map in the sidebar, in place of
the Explorer. For a full-size map, run **Petri Dish: Open in Editor** from the Command
Palette, or click the button in the sidebar's title bar.

To find a file on the map, right-click it in the Explorer or on its editor tab and choose
**Reveal in Petri Dish**. The target button in the map's title bar does the same for the
file you're editing.

## Using the map

| | |
| --- | --- |
| Zoom | Mouse wheel, pinch on a trackpad, or ⌘/Ctrl + scroll |
| Pan | Drag, or scroll with two fingers on a trackpad |
| Fly to a directory | Double-click it |
| See the whole map | `Esc` |
| Open a file | Click it |
| Close a file | Middle-click it |
| Style a directory, star a name, copy a path, reveal in the Explorer | Right-click |
| Find a file or directory | `/` |
| See a truncated name in full | Hover it |
| Follow the file you're editing | The **Follow editor** toggle, top left |

Up close, each file is a page showing the same icon the Explorer gives it, from your
file icon theme, with its name below. An image file shows the image itself instead. Further
out, files are small shapes in their icon's colour, so a file type is the same colour on the
map as in the Explorer.

Files open in any editor tab glow. The file you're editing has a bright white core, so
you can pick it out even when the whole repository is in view, and up close it is ringed
in your theme's focus colour.

Hovering a file shows its whole name, if the name has been shortened to fit. Nothing about
the name changes size or fades — it simply stops being truncated.

## Symbolic links

A symbolic link is marked with **↪** before its name, and hovering it shows what it points
at. If the link points at something that's on the map too, clicking it goes there instead of
opening the link — the thing at the other end is the thing you were looking for. To open the
link itself, right-click it and choose **Open**.

## Uncommitted changes

In a git repository, the names of changed files show what has changed since the last
commit, staged or not:

- **Added** files, including untracked ones, have green names and an **A** badge.
- **Modified** files have yellow names and an **M** badge.
- **Renamed** or moved files show only at their new path, with yellow names and an **R**
  badge.
- **Deleted** files stay on the map, faded and struck through with red stripes, with red
  names and a **D** badge. Once the deletion is committed, the file leaves the map.

Renames are shown as git reports them, and git only recognises a rename once it's staged.
Until then, a moved file shows as deleted at its old path and added at its new one, the
same as in the Source Control view. Statuses update when you save, and after any git
operation. They aren't shown in a folder that isn't a git
repository, or in a workspace you haven't trusted, where git isn't run.

## Finding things

Press `/` with the map focused, or use the search button in the sidebar's title bar or
**Petri Dish: Find on Map** from the Command Palette. As you type, everything except the matches dims. The directories
leading to a match stay lit, so even zoomed right out you can see where the matches are.

The best matches are listed under the box: exact names first, then names that start with
what you typed, then names that contain it. Use ↑ and ↓ to choose one, Enter to fly to it,
and ⌘/Ctrl+Enter to open it. Include a `/` to match against the whole path, as in
`ui/button`. Escape closes the search.

When files change, the map eases from its old layout to its new one, so you can see what
moved. It snaps instead if your system is set to reduce motion.

## Starring

Right-click a file or directory and choose **Star** to keep its name on the map at every
zoom level, marked with ★. It scales like any other name as you zoom in, but never gets
smaller than a readable size, however far out you go. Use it for landmarks: the places
you go often, or want to find from anywhere.

Stars are saved to `.petri-dish/styles.json` with the directory styles, as `"star": true`,
so they're shared the same way. **Reset style** leaves a star in place.

## Styling directories

Right-click a directory to give it a shape, a colour and a texture. Hovering over an
option previews it, and clicking applies it. Styles are saved to `.petri-dish/styles.json`
in the workspace folder:

```json
{
  "version": 1,
  "styles": {
    "apps/web": { "shape": "hexagon", "color": "#4f8fd6" },
    "packages": { "pattern": "dots", "patternScale": 1.5 }
  }
}
```

Commit this file to share one map with everyone who works on the repository. It is
watched, so a teammate's changes show up as soon as you pull them. Each style applies
only to the directory it's set on, never to what's inside it.

Every entry in the file is validated before it's used. A file in a repository you've just
cloned can't do anything beyond colouring the map.

## How files are found

In a git repository with at least one commit, the map asks git for the file list. That's
fast even in very large monorepos, and it follows all of git's ignore rules. Anywhere else,
it walks the filesystem instead, following `.gitignore` files the same way. That covers
folders that aren't repositories, repositories with no commits yet, and workspaces you
haven't trusted.

Git isn't run at all in an untrusted workspace. A repository's own git config can name
programs for git to run, so the map walks the filesystem until you trust the workspace,
then switches to git.

To leave things off the map on top of `.gitignore`, list them in `petriDish.exclude` using
`.gitignore` syntax:

```json
"petriDish.exclude": ["docs/", "*.snap", "fixtures/large/"]
```

## Several folders

In a multi-root workspace each folder is a directory on one shared map, named after the
folder. Each folder keeps its own `.petri-dish/styles.json`, and its own
`.petri-dish/layout.json` if the layout is committed. Those files mean the same thing whether
the folder is opened alone or with others.

## Keeping the map the same

The map is worked out from the files themselves, so everyone looking at the same commit
sees the same map, on any machine, whether or not anything was cached. The layout is kept
between sessions anyway, to save working it out again at startup: by default in the
editor's private workspace storage, or in `.petri-dish/layout.json` if you set
`petriDish.layout.persistence` to `repository`. Deleting either costs a moment at the next
start and changes nothing about what you see.

Deleting a file closes the space it held, and everything near it shifts a little to take
it up. Put the file back — switch branches, undo a delete — and everything returns exactly
where it was, because the map is worked out from the files rather than remembered.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `petriDish.exclude` | `[]` | Paths to leave off the map, in `.gitignore` syntax |
| `petriDish.scan.strategy` | `auto` | `git`, `fs`, or `auto` to choose per folder |
| `petriDish.maxFiles` | `200000` | Show an error instead of a map beyond this many files |
| `petriDish.sizeExponent` | `0.7` | `1` makes area strictly proportional to bytes; lower values let small files stay visible |
| `petriDish.minFileBytes` | `256` | Files smaller than this are drawn at this size |
| `petriDish.padding` | `0.05` | Space between sibling circles |
| `petriDish.layout.persistence` | `workspaceStorage` | `workspaceStorage`, `repository`, or `none` |

**Follow editor** is a toggle at the top left of the map. With it on, the map flies to each
file as you switch to it; the choice is remembered across windows.

## Commands

| Command | |
| --- | --- |
| Petri Dish: Open in Editor | Open the map in an editor tab |
| Petri Dish: Reveal Active File | Fly to the file you're editing |
| Reveal in Petri Dish | From the Explorer or an editor tab's context menu |
| Petri Dish: Rescan Workspace | Re-read the files, for changes made outside the editor |
| Petri Dish: Reset Layout | Discard the cached layout and lay everything out afresh |

## Keeping up with changes

The map doesn't use a recursive file watcher. On a large repository that can mean watching
millions of files. Instead, the map updates when:

- you save a file
- you create, delete or rename files in the editor
- a git operation such as checkout, pull or commit changes the repository
- you come back to the editor window

A change made outside the editor, in a folder that isn't a git repository, shows up the
next time you return to the window, or when you run **Rescan Workspace**.

## Limitations

- In git repositories, the size of an unmodified file comes from git's copy of it. That can
  differ slightly from the size on disk when line endings are converted, and a Git LFS file
  counts as its pointer, not its content.
- A file committed despite matching `.gitignore` is on the map with git, but not with the
  filesystem walk.
- The map keeps its GPU state while hidden, so switching back to it is instant. That
  costs some memory while it's out of sight.
- The map requires WebGL 2, which every current VSCode build supports.
