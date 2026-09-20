import type { MapView, SearchResult } from './MapView.js';

/** Results listed under the box. The rest are still lit on the map and counted. */
const LISTED = 8;
/** Pause in typing before searching, so a burst of keys costs one search. */
const DEBOUNCE_MS = 60;

export interface SearchBoxActions {
  openFile(path: string): void;
}

/**
 * Find on the map: a box that dims everything but the matches as you type.
 *
 * ↑/↓ move through the listed matches, Enter flies to the one selected, ⌘/Ctrl+Enter
 * opens it, and Escape closes the box and brings the whole map back.
 */
export class SearchBox {
  private root: HTMLDivElement;
  private input: HTMLInputElement;
  private count: HTMLSpanElement;
  private list: HTMLUListElement;
  private results: SearchResult[] = [];
  private selected = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly view: MapView,
    private readonly actions: SearchBoxActions,
    container: HTMLElement,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'search';
    this.root.hidden = true;

    const row = document.createElement('div');
    row.className = 'search-row';
    this.input = document.createElement('input');
    this.input.className = 'search-input';
    this.input.type = 'text';
    this.input.placeholder = 'Find on map';
    this.input.spellcheck = false;
    this.input.setAttribute('aria-label', 'Find on map');
    this.count = document.createElement('span');
    this.count.className = 'search-count';
    row.append(this.input, this.count);

    this.list = document.createElement('ul');
    this.list.className = 'search-results';
    this.list.setAttribute('role', 'listbox');

    this.root.append(row, this.list);
    container.append(this.root);

    this.input.addEventListener('input', () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.run(), DEBOUNCE_MS);
    });
    this.input.addEventListener('keydown', this.onKey);
    // Keys typed into the box are the box's, not the map's.
    this.root.addEventListener('keydown', (e) => e.stopPropagation());
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  /** Shows the box and puts the cursor in it, keeping whatever was typed last time. */
  open(): void {
    this.root.hidden = false;
    this.input.focus();
    this.input.select();
    if (this.input.value) this.run();
  }

  close(): void {
    if (this.root.hidden) return;
    this.root.hidden = true;
    this.view.clearSearch();
    this.input.blur();
  }

  private run(): void {
    const { total, results } = this.view.setSearch(this.input.value, LISTED);
    this.results = results;
    this.selected = 0;
    const query = this.input.value.trim();
    this.count.textContent = query === '' ? '' : total === 0 ? 'No matches' : `${total.toLocaleString()}`;
    this.count.title = query === '' ? '' : `${total.toLocaleString()} match${total === 1 ? '' : 'es'}`;
    this.render();
  }

  private render(): void {
    this.list.replaceChildren(
      ...this.results.map((result, i) => {
        const item = document.createElement('li');
        item.className = 'search-result';
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(i === this.selected));
        const name = document.createElement('span');
        name.className = 'search-name';
        name.textContent = result.name + (result.isDir ? '/' : '');
        const where = document.createElement('span');
        where.className = 'search-path';
        where.textContent = result.path.slice(0, Math.max(0, result.path.length - result.name.length - 1));
        item.append(name, where);
        item.addEventListener('mousedown', (e) => e.preventDefault());
        item.addEventListener('click', () => this.go(i));
        return item;
      }),
    );
  }

  private go(i: number): void {
    const result = this.results[i];
    if (!result) return;
    this.selected = i;
    this.render();
    this.view.focusSearchResult(result.path);
  }

  private onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (this.results.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      this.selected = (this.selected + step + this.results.length) % this.results.length;
      this.render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const result = this.results[this.selected];
      if (!result) return;
      if ((e.metaKey || e.ctrlKey) && !result.isDir) this.actions.openFile(result.path);
      else this.go(this.selected);
    }
  };
}

/**
 * Whether a key press should open the search: `/` when not already typing somewhere, as in
 * many browsers and tools. Not ⌘F / Ctrl+F, which VSCode keeps for finding within a file.
 */
export function opensSearch(e: KeyboardEvent): boolean {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
  return e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey;
}
