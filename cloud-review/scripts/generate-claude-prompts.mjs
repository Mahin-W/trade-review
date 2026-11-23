import {readFileSync, writeFileSync} from 'node:fs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const schedule = JSON.parse(read('integrations/claude-schedule.json'));
const template = read('integrations/claude-intraday-instructions.txt');
const check = process.argv.includes('--check');

for (const task of schedule.tasks.filter(task => task.scheduledHour !== 9)) {
  const text = template.replaceAll('{{SCHEDULED_HOUR}}', String(task.scheduledHour));
  const path = new URL(`integrations/${task.promptFile}`, root);
  if (check) {
    if (readFileSync(path, 'utf8') !== text) throw new Error(`${task.promptFile} differs from the hourly template`);
  } else writeFileSync(path, text);
}
