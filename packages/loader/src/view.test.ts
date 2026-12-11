// @vitest-environment jsdom
/**
 * The loader's screens, in a page.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomView, showFramed, showUnsupported, type MachineRow } from './view';

function page(): { root: HTMLElement; app: HTMLElement; view: DomView } {
  const root = document.createElement('div');
  const app = document.createElement('div');
  document.body.append(root, app);
  return { root, app, view: new DomView(root, app) };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("the loader's screens", () => {
  it('hands the page to the UI when hidden', () => {
    const { root, app, view } = page();
    view.show({ kind: 'status', tone: 'progress', title: 'Connecting…' });
    expect(root.hidden).toBe(false);
    expect(app.hidden).toBe(true);

    view.show({ kind: 'hidden' });

    expect(root.hidden).toBe(true);
    expect(app.hidden).toBe(false);
  });

  it('takes a pasted link', () => {
    const { root, view } = page();
    const onLink = vi.fn();
    view.show({ kind: 'welcome', iosTab: false, onLink });

    const input = root.querySelector('input') as HTMLInputElement;
    input.value = 'https://relay.test/pair#m=m&s=s';
    root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));

    expect(onLink).toHaveBeenCalledWith('https://relay.test/pair#m=m&s=s');
  });

  it('tells an iPhone in a Safari tab to pair from the Home Screen app', () => {
    const { root, view } = page();

    view.show({ kind: 'welcome', iosTab: true, onLink: () => undefined });

    expect(root.textContent).toContain('Add Sqowe Remote to your Home Screen first.');
  });

  it('refuses a name that could rearrange the approval, and pairs with a good one', () => {
    const { root, view } = page();
    const onPair = vi.fn();
    view.show({
      kind: 'name',
      name: 'iPhone Safari',
      replacing: false,
      iosTab: false,
      onPair,
      onCancel: () => undefined,
    });
    const input = root.querySelector('input') as HTMLInputElement;
    const form = root.querySelector('form') as HTMLFormElement;

    input.value = 'iPhone‮evil';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(onPair).not.toHaveBeenCalled();
    expect(root.querySelector('.loader-error')?.hasAttribute('hidden')).toBe(false);

    input.value = '  My phone  ';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(onPair).toHaveBeenCalledWith('My phone');
  });

  it('says what a paired phone can do while the computer asks', () => {
    const { root, view } = page();

    view.show({ kind: 'waiting', step: 'waiting', onCancel: () => undefined });

    expect(root.textContent).toContain('including allowing commands to run on the computer');
  });

  it('runs the action of a status', () => {
    const { root, view } = page();
    const run = vi.fn();
    view.show({ kind: 'status', tone: 'error', title: 'Gone', action: { label: 'Pair again', run } });

    (root.querySelector('button') as HTMLButtonElement).click();

    expect(run).toHaveBeenCalled();
  });

  it('runs the second button of a status — to the list of the computers, say', () => {
    const { root, view } = page();
    const run = vi.fn();
    const back = vi.fn();
    view.show({
      kind: 'status',
      tone: 'waiting',
      title: 'MacBook is offline',
      action: { label: 'Pair again', run },
      secondary: { label: 'Your computers', run: back },
    });

    const buttons = [...root.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Pair again', 'Your computers']);
    buttons[1]?.click();

    expect(back).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('leads back from pairing to the computers, when the phone has some', () => {
    const { root, view } = page();
    view.show({ kind: 'welcome', iosTab: false, onLink: () => undefined });
    expect(root.textContent).not.toContain('Back to your computers');

    const onBack = vi.fn();
    view.show({ kind: 'welcome', iosTab: false, onLink: () => undefined, onBack });
    const back = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Back to your computers');
    back?.click();

    expect(onBack).toHaveBeenCalled();
  });

  describe('the list of the computers', () => {
    function row(over: Partial<MachineRow> = {}): MachineRow {
      return {
        machine: 'm1',
        title: 'Sqowe Wingman',
        subtitle: 'MacBook',
        status: '2 windows',
        tone: 'ready',
        waiting: 0,
        onOpen: vi.fn(),
        onForget: vi.fn(),
        ...over,
      };
    }

    it('names every computer and says how it stands', () => {
      const { root, view } = page();
      view.show({
        kind: 'machines',
        machines: [row(), row({ machine: 'm2', title: 'Sqowe Pilot', subtitle: 'Studio', status: 'Offline', tone: 'waiting' })],
        onPair: () => undefined,
      });

      const items = [...root.querySelectorAll('.loader-machine')];
      expect(items.map((item) => item.querySelector('.loader-machine-title')?.textContent)).toEqual([
        'Sqowe Wingman',
        'Sqowe Pilot',
      ]);
      expect(items[1]?.textContent).toContain('Studio');
      expect(items[1]?.textContent).toContain('Offline');
    });

    it('shows how many questions wait, and nothing when none do', () => {
      const { root, view } = page();
      view.show({
        kind: 'machines',
        machines: [row({ waiting: 3 }), row({ machine: 'm2', waiting: 0 })],
        onPair: () => undefined,
      });

      const badges = [...root.querySelectorAll('.loader-badge')];
      expect(badges).toHaveLength(1);
      expect(badges[0]?.textContent).toBe('3');
      expect(badges[0]?.getAttribute('aria-label')).toBe('3 questions wait');
    });

    it('opens a computer with a tap', () => {
      const { root, view } = page();
      const one = row();
      view.show({ kind: 'machines', machines: [one], onPair: () => undefined });

      (root.querySelector('.loader-machine-open') as HTMLButtonElement).click();

      expect(one.onOpen).toHaveBeenCalled();
    });

    it('forgets a computer only after a second tap that says so', () => {
      const { root, view } = page();
      const one = row();
      view.show({ kind: 'machines', machines: [one], onPair: () => undefined });
      const buttons = (): HTMLButtonElement[] => [...root.querySelectorAll('.loader-machine-actions button')] as HTMLButtonElement[];

      buttons()[0]?.click();
      expect(one.onForget).not.toHaveBeenCalled();
      expect(root.textContent).toContain('Forget this computer?');

      // "Keep" takes the question back.
      buttons().find((b) => b.textContent === 'Keep')?.click();
      expect(root.textContent).not.toContain('Forget this computer?');

      buttons()[0]?.click();
      buttons().find((b) => b.textContent === 'Forget')?.click();
      expect(one.onForget).toHaveBeenCalledTimes(1);
    });

    it('says what happened to a computer, and pairs another', () => {
      const { root, view } = page();
      const onPair = vi.fn();
      view.show({
        kind: 'machines',
        machines: [row()],
        notice: 'Sqowe Pilot on Studio removed this phone.',
        onPair,
      });
      expect(root.textContent).toContain('Sqowe Pilot on Studio removed this phone.');

      [...root.querySelectorAll('button')].find((b) => b.textContent === 'Pair another computer')?.click();

      expect(onPair).toHaveBeenCalled();
    });

    it('shows the names as text, never as markup', () => {
      const { root, view } = page();
      view.show({
        kind: 'machines',
        machines: [row({ title: '<img src=x onerror=alert(1)>', subtitle: '<b>Mac</b>' })],
        onPair: () => undefined,
      });

      expect(root.querySelector('img[src="x"]')).toBeNull();
      expect(root.querySelector('b')).toBeNull();
      expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
    });
  });

  it('shows text as text, never as markup', () => {
    const { root, view } = page();

    view.show({ kind: 'status', tone: 'error', title: '<img src=x onerror=alert(1)>' });

    expect(root.querySelector('img[src="x"]')).toBeNull();
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  describe('the camera', () => {
    /** A camera whose permission prompt the test answers when it wants. */
    function deferredCamera(): {
      track: { stop: ReturnType<typeof vi.fn> };
      grant: () => void;
      restore: () => void;
    } {
      const track = { stop: vi.fn() };
      let grant!: () => void;
      const granted = new Promise<unknown>((resolve) => {
        grant = () => resolve({ getTracks: () => [track] });
      });
      const had = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia: () => granted },
        configurable: true,
      });
      return {
        track,
        grant,
        restore: () => {
          if (had) Object.defineProperty(navigator, 'mediaDevices', had);
          else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
        },
      };
    }

    async function settle(): Promise<void> {
      for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    }

    function scanButton(root: HTMLElement): HTMLButtonElement {
      return [...root.querySelectorAll('button')].find(
        (b) => b.textContent === 'Scan the code',
      ) as HTMLButtonElement;
    }

    it('lets the camera go when it is stopped while the permission is asked', async () => {
      const camera = deferredCamera();
      try {
        const { root, view } = page();
        const onLink = vi.fn();
        view.show({ kind: 'welcome', iosTab: false, onLink });
        scanButton(root).click();

        // Stopped before the user answered the permission prompt…
        const stop = [...root.querySelectorAll('button')].find(
          (b) => b.textContent === 'Stop the camera',
        ) as HTMLButtonElement;
        stop.click();
        // …and the permission comes after.
        camera.grant();
        await settle();

        expect(camera.track.stop).toHaveBeenCalled();
        expect(root.querySelector('video')).toBeNull();
        expect(onLink).not.toHaveBeenCalled();
      } finally {
        camera.restore();
      }
    });

    it('lets the camera go when the screen changes while the permission is asked', async () => {
      const camera = deferredCamera();
      try {
        const { root, view } = page();
        view.show({ kind: 'welcome', iosTab: false, onLink: () => undefined });
        scanButton(root).click();

        view.show({ kind: 'status', tone: 'progress', title: 'Connecting…' });
        camera.grant();
        await settle();

        expect(camera.track.stop).toHaveBeenCalled();
      } finally {
        camera.restore();
      }
    });

    it('lets the camera go when it is stopped while the video starts to play', async () => {
      const camera = deferredCamera();
      // The video never starts to play: the start waits there for ever.
      const play = vi
        .spyOn(HTMLMediaElement.prototype, 'play')
        .mockImplementation(() => new Promise<void>(() => undefined));
      try {
        const { root, view } = page();
        view.show({ kind: 'welcome', iosTab: false, onLink: () => undefined });
        scanButton(root).click();
        camera.grant();
        await settle();
        expect(play).toHaveBeenCalled();
        expect(camera.track.stop).not.toHaveBeenCalled();

        // Stopped while the video is starting: the camera goes at once.
        const stop = [...root.querySelectorAll('button')].find(
          (b) => b.textContent === 'Stop the camera',
        ) as HTMLButtonElement;
        stop.click();

        expect(camera.track.stop).toHaveBeenCalled();
      } finally {
        play.mockRestore();
        camera.restore();
      }
    });

    it('keeps the camera on while it scans', async () => {
      const camera = deferredCamera();
      try {
        const { root, view } = page();
        view.show({ kind: 'welcome', iosTab: false, onLink: () => undefined });
        scanButton(root).click();

        camera.grant();
        await settle();

        expect(camera.track.stop).not.toHaveBeenCalled();
        expect(root.querySelector('video')).not.toBeNull();
        // And it goes off when the screen does.
        view.show({ kind: 'hidden' });
        expect(camera.track.stop).toHaveBeenCalled();
      } finally {
        camera.restore();
      }
    });
  });

  it('refuses to run inside another page, and says what the browser lacks', () => {
    const root = document.createElement('div');

    showFramed(root);
    expect(root.textContent).toContain('does not run inside another page');

    showUnsupported(root, 'IndexedDB');
    expect(root.textContent).toContain('It has no IndexedDB.');
  });
});
