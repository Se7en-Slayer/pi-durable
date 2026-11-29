import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const required = ['implementation','tests','independentReview','documentation','implementationDiff'];
const identity = value => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : '';

export async function evaluateClosure(record, root) {
  const blockers = [];
  const owner = identity(record.owner);
  const authors = Array.isArray(record.implementationAuthors) ? record.implementationAuthors.map(identity) : [];
  if (!record.revision || !owner) blockers.push('Missing revision or milestone owner');
  if (!authors.length || authors.some(author=>!author)) blockers.push('Missing or invalid implementation authors');
  if (!Array.isArray(record.blockers)) blockers.push('Missing blocker assessment');
  else blockers.push(...record.blockers);
  for (const key of new Set([...required,...Object.keys(record.evidence ?? {})])) {
    const proof = record.evidence?.[key];
    const reviewer = identity(proof?.reviewer);
    if (!proof?.path || proof.status !== 'pass' || proof.revision !== record.revision ||
        !reviewer || (key === 'independentReview' && (reviewer === owner || authors.includes(reviewer)))) {
      blockers.push('Missing or invalid evidence: '+key);
      continue;
    }
    try {
      const hash = createHash('sha256').update(await readFile(resolve(root,proof.path))).digest('hex');
      if (hash !== proof.sha256) blockers.push('Evidence changed: '+key);
    } catch {
      blockers.push('Evidence unavailable: '+key);
    }
  }
  return {eligible:blockers.length===0,blockers};
}

if (process.argv[1]?.endsWith('/milestone-closure.mjs')) {
  const file = resolve(process.argv[2]);
  const result = await evaluateClosure(JSON.parse(await readFile(file,'utf8')),dirname(file));
  console.log(JSON.stringify(result,null,2));
  process.exitCode = result.eligible ? 0 : 1;
}
