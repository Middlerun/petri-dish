import { fromWire, type HostToWebview, type WebviewToHost } from '../shared/protocol.js';
import { ContextMenu } from './ContextMenu.js';
import { MapView } from './MapView.js';
import { opensSearch, SearchBox } from './SearchBox.js';
import { Toolbar } from './Toolbar.js';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };

const vscode = acquireVsCodeApi();
const post = (msg: WebviewToHost): void => vscode.postMessage(msg);

const canvas = document.getElementById('map') as HTMLCanvasElement;
const labelCanvas = document.getElementById('labels') as HTMLCanvasElement;
const statusEl = document.getElementById('status')!;
const hintEl = document.getElementById('hint')!;

let view: MapView;
let menu: ContextMenu | undefined;
let searchBox: SearchBox | undefined;
let toolbar: Toolbar | undefined;
try {
  view = new MapView(canvas, labelCanvas, {
    onOpenFile: (path, preview) => post({ type: 'openFile', path, preview }),
    onCloseFile: (path) => post({ type: 'closeFile', path }),
    onContextMenu: (target) => menu?.open(target, document.body),
    onStatus: (text) => {
      statusEl.textContent = text;
    },
  });
  menu = new ContextMenu(view, {
    setStyle: (path, style) => post({ type: 'setStyle', path, style }),
    openFile: (path) => post({ type: 'openFile', path, preview: false }),
    openFileWith: (path) => post({ type: 'openFileWith', path }),
    closeFile: (path) => post({ type: 'closeFile', path }),
    revealInExplorer: (path) => post({ type: 'revealInExplorer', path }),
    copyPath: (path) => post({ type: 'copyPath', path }),
    repack: (path) => post({ type: 'repack', path }),
  });
  searchBox = new SearchBox(
    view,
    { openFile: (path) => post({ type: 'openFile', path, preview: false }) },
    document.body,
  );
  toolbar = new Toolbar(
    { setFollowActiveEditor: (value) => post({ type: 'setFollowActiveEditor', value }) },
    document.body,
  );
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  hintEl.textContent = message;
  hintEl.classList.add('visible', 'error');
  post({ type: 'error', message });
  throw err;
}

let shownHint = false;

window.addEventListener('message', (event: MessageEvent<HostToWebview>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'tree': {
      view.setTree(fromWire(msg.tree));
      // A tree arriving means whatever error was showing — too many files, say, before an
      // exclude was added — has been dealt with.
      if (hintEl.classList.contains('error')) hintEl.classList.remove('visible', 'error');
      // Only for the first tree. Later ones arrive on every save and restyle, and a hint
      // reappearing each time would just be noise.
      if (!shownHint) {
        shownHint = true;
        const { nodes } = view.stats();
        hintEl.textContent =
          `${nodes.toLocaleString()} nodes · scroll to zoom · drag to pan · double-click a directory to fit · ` +
          'right-click to style · middle-click to close a file';
        hintEl.classList.add('visible');
        setTimeout(() => hintEl.classList.remove('visible'), 6000);
      }
      break;
    }
    case 'styles': {
      view.setStyles(msg.styles);
      break;
    }
    case 'gitStatus': {
      view.setGitStatus(msg.status);
      break;
    }
    case 'symlinks': {
      view.setSymlinks(msg.links);
      break;
    }
    case 'settings': {
      toolbar?.setFollowActiveEditor(msg.followActiveEditor);
      break;
    }
    case 'iconTheme': {
      view.setIconTheme(msg.theme);
      break;
    }
    case 'resourceRoots': {
      view.setResourceRoots(msg.roots);
      break;
    }
    case 'find': {
      searchBox?.open();
      break;
    }
    case 'openFiles': {
      view.setOpenFiles(msg.open, msg.active, msg.dirty);
      break;
    }
    case 'reveal': {
      if (!view.revealPath(msg.path, msg.animate)) {
        statusEl.textContent = `${msg.path} is not on the map`;
      }
      break;
    }
    case 'scanProgress': {
      statusEl.textContent = msg.done ? '' : `scanning… ${msg.files.toLocaleString()} files`;
      break;
    }
    case 'error': {
      hintEl.textContent = msg.message;
      hintEl.classList.add('visible', 'error');
      break;
    }
    default:
      break;
  }
});

window.addEventListener('keydown', (e) => {
  if (opensSearch(e)) {
    e.preventDefault();
    searchBox?.open();
  } else if (e.key === 'Escape') {
    // With a search open, Escape leaves the search; otherwise it frames the whole map.
    if (searchBox?.isOpen) searchBox.close();
    else view.fitRoot();
  }
});

post({ type: 'ready' });
