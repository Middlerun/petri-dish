/**
 * The map's own controls, at the top left.
 *
 * Just the one so far. "Follow the active editor" used to be a setting, which is the wrong
 * place for it: it is something you switch on for a minute while finding your way around a
 * part of the repository, and off again once you have. A control on the map itself costs
 * one click instead of a trip to the settings editor, and it shows its state without
 * having to be asked.
 */
export interface ToolbarActions {
  setFollowActiveEditor(value: boolean): void;
}

export class Toolbar {
  private root: HTMLDivElement;
  private follow: HTMLButtonElement;
  private following = false;

  constructor(
    private readonly actions: ToolbarActions,
    container: HTMLElement,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'toolbar';

    this.follow = document.createElement('button');
    this.follow.type = 'button';
    this.follow.className = 'toolbar-toggle';
    this.follow.title = 'Fly to the active file on the map whenever you switch editors';

    const icon = document.createElement('span');
    icon.className = 'toolbar-icon';
    // Decorative: the label beside it already names the control, and at narrow widths the
    // button's own title carries it.
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = '◎';
    const label = document.createElement('span');
    label.className = 'toolbar-label';
    label.textContent = 'Follow editor';
    this.follow.append(icon, label);

    this.follow.addEventListener('click', () => {
      // Set here as well as on the host's reply, so the button answers the click at once.
      this.setFollowActiveEditor(!this.following);
      this.actions.setFollowActiveEditor(this.following);
    });
    // The map's keys — `/` to search, Escape to frame everything — are the map's, and a
    // focused button must not swallow Space or Enter into them either.
    this.follow.addEventListener('keydown', (e) => e.stopPropagation());

    this.root.append(this.follow);
    container.append(this.root);
    this.render();
  }

  /** Shows the state the host holds, which is the one that persists. */
  setFollowActiveEditor(value: boolean): void {
    this.following = value;
    this.render();
  }

  private render(): void {
    this.follow.setAttribute('aria-pressed', String(this.following));
    this.follow.classList.toggle('on', this.following);
  }
}
