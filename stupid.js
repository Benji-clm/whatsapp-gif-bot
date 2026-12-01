import { readFile, writeFile, rename } from 'node:fs/promises';
import { normalizeUserId } from './admin.js';

// Change this word to rename all three commands.
export const STUPID_COMMAND = 'retard';

export function parseStupidCommand(text) {
  const [prefix] = text.split(/\s/, 1);
  if (prefix.toLowerCase() !== STUPID_COMMAND.toLowerCase()) return null;
  const target = text.slice(prefix.length).trim().replace(/\s+/g, ' ');
  return { name: 'stupid-counter', target, leaderboard: target.toLowerCase() === 'leaderboard' };
}

const mention = id => `@${id.split('@')[0]}`;

export async function createStupidCounter(path) {
  let state = { group: 0, people: [] };
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'));
    if (!Number.isSafeInteger(saved.group) || saved.group < 0 || !Array.isArray(saved.people)
      || saved.people.some(person => typeof person.id !== 'string' || normalizeUserId(person.id) !== person.id
        || !Number.isSafeInteger(person.count) || person.count < 0)
      || new Set(saved.people.map(person => person.id)).size !== saved.people.length) {
      throw new Error('Invalid counter data');
    }
    state = saved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Could not load stupid-counters.json; use { group, people: [{ id, count }] } with WhatsApp user IDs before restarting.');
  }

  return async (command, reply) => {
    const targetIds = [...new Set((command.targetIds ?? []).map(normalizeUserId).filter(Boolean))];
    if (command.action === 'clear' || (!command.leaderboard && command.target)) {
      if (!targetIds.length) {
        await reply(`Usage: ${command.action === 'clear' ? 'clear' : STUPID_COMMAND} @person (select one person from the WhatsApp mention menu).`);
        return;
      }
    }
    if (command.action === 'clear') {
      const people = state.people.filter(person => !targetIds.includes(person.id));
      if (people.length === state.people.length) {
        await reply(`No counter found for ${mention(targetIds[0])}.`, targetIds);
        return;
      }
      const next = { ...state, people };
      await writeFile(`${path}.tmp`, JSON.stringify(next, null, 2));
      await rename(`${path}.tmp`, path);
      state = next;
      await reply(`Removed ${mention(targetIds[0])} from the leaderboard.`, targetIds);
      return;
    }
    if (command.leaderboard) {
      const people = [...state.people].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
      const total = state.group + people.reduce((sum, person) => sum + person.count, 0);
      await reply([
        `${STUPID_COMMAND} leaderboard`,
        `Total: ${total}`,
        `Group: ${state.group}`,
        '',
        ...people.map((person, index) => `${index + 1}. ${mention(person.id)}: ${person.count}`),
        ...(!people.length ? ['No individual counters yet.'] : []),
      ].join('\n'), people.map(person => person.id));
      return;
    }
    const next = { group: state.group, people: state.people.map(person => ({ ...person })) };
    let label = 'Group';
    let count;
    let mentions = [];
    if (!command.target) {
      count = ++next.group;
    } else {
      let person = next.people.find(person => targetIds.includes(person.id));
      if (!person) {
        person = { id: targetIds.find(id => id.endsWith('@s.whatsapp.net')) ?? targetIds[0], count: 0 };
        next.people.push(person);
      }
      label = mention(person.id);
      mentions = [person.id];
      count = ++person.count;
    }
    await writeFile(`${path}.tmp`, JSON.stringify(next, null, 2));
    await rename(`${path}.tmp`, path);
    state = next;
    await reply(`${label} ${STUPID_COMMAND} counter: ${count}`, mentions);
  };
}
