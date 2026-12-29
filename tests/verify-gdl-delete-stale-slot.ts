/**
 * BUG.gdl-delete-stale-slot: CharacterDelete names a slot in the last list. The
 * older GDL (reference/classic/Seedsow/Source/Client.cpp DeleteCharacter)
 * erases the row from its own copy and answers with 0xF655 alone, no new list.
 */
import { describe, it, expect } from 'vitest';
import { characterSlotIndex, charactersAfterDeleteConfirmed } from '../packages/renderer/src/session/SessionLifecycle.js';

const LIST = ['Alpha', 'Bravo', 'Carol', 'Delta'].map((name, i) => ({ id: 0x50000001 + i, name }));

describe('a delete on a server that sends no list after it', () => {
  it('the next delete still names the character the player picked', () => {
    const server = [...LIST];
    let ours = [...LIST];
    const remove = (name: string): string => {
      const guid = ours.find((c) => c.name === name)!.id;
      const [gone] = server.splice(characterSlotIndex(ours, guid), 1); // m_CharactersSent.erase
      ours = charactersAfterDeleteConfirmed(ours, guid) ?? ours; // 0xF655
      return gone!.name;
    };
    expect(remove('Alpha')).toBe('Alpha');
    expect(remove('Bravo')).toBe('Bravo');
    expect(ours).toEqual(server);
  });

  it('a confirmation for a character not in the list, or with no delete sent, changes nothing', () => {
    expect(charactersAfterDeleteConfirmed(LIST, 0x51234567)).toBeNull();
    expect(charactersAfterDeleteConfirmed(LIST, null)).toBeNull();
    expect(LIST).toHaveLength(4);
  });
});
