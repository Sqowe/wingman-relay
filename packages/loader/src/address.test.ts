// @vitest-environment node
/**
 * The page's address — what it asks for, and how the page moves.
 */

import { describe, expect, it } from 'vitest';
import { addressOf, readAddress, type PageTarget } from './address';

describe("the page's address", () => {
  it('reads a computer, a room, the computer\'s rooms and the list of computers', () => {
    expect(readAddress('#machine=m1&room=r1')).toEqual({ machine: 'm1', room: 'r1', rooms: false, machines: false });
    expect(readAddress('#machine=m1&rooms')).toEqual({ machine: 'm1', rooms: true, machines: false });
    expect(readAddress('#machines')).toEqual({ rooms: false, machines: true });
    expect(readAddress('')).toEqual({ rooms: false, machines: false });
  });

  it('reads the addresses of loader 1 — a room, or the rooms, of the only computer', () => {
    expect(readAddress('#room=r1')).toEqual({ room: 'r1', rooms: false, machines: false });
    expect(readAddress('#rooms')).toEqual({ rooms: true, machines: false });
  });

  it('reads what a notification of a host leads to', () => {
    // `roomPageUrl` of the host side: the machine first, both encoded.
    expect(readAddress('#machine=m%2F1&room=a%20b%26c')).toMatchObject({ machine: 'm/1', room: 'a b&c' });
  });

  it('ignores an empty value', () => {
    expect(readAddress('#machine=&room=')).toEqual({ rooms: false, machines: false });
  });

  it('writes every target so that it reads back the same', () => {
    const targets: PageTarget[] = [
      { machine: 'm/1', room: 'a b&c' },
      { machine: 'm1' },
      { machine: 'm1', rooms: true },
      { machines: true },
    ];
    for (const target of targets) {
      const back = readAddress(addressOf(target));
      if (target && 'machines' in target) {
        expect(back.machines).toBe(true);
      } else if (target) {
        expect(back.machine).toBe(target.machine);
        expect(back.room).toBe('room' in target ? target.room : undefined);
        expect(back.rooms).toBe('rooms' in target);
      }
    }
    expect(addressOf(undefined)).toBe('');
  });
});
