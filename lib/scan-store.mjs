import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

function publicJob(job) {
  return {
    id: job.id, status: job.status, phase: job.phase, version: job.version,
    error: job.error || '', createdAt: job.createdAt, updatedAt: job.updatedAt || job.createdAt,
    completedAt: job.completedAt || null, retryOf: job.retryOf || '',
    mid: job.mid, limit: job.snapshot.limit, options: job.options, checkpoint: job.checkpoint || {},
    // Resource records are append-only JSONL so a progress update never has to
    // rewrite a growing manifest. They are hydrated during loadAll().
    snapshot: { ...job.snapshot, items: [] }
  };
}

async function atomicJson(filename, value) {
  const serialized = JSON.stringify(value);
  const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, serialized, 'utf8');
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(temporary, filename);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }
  if (['EPERM', 'EACCES', 'EBUSY'].includes(lastError?.code)) {
    await writeFile(filename, serialized, 'utf8');
    await unlink(temporary).catch(() => {});
    return;
  }
  await unlink(temporary).catch(() => {});
  throw lastError;
}

export function createScanStore(root) {
  const jobsDir = path.join(root, '.bili-archive-data', 'jobs');
  const writeQueues = new Map();

  function enqueue(jobId, work) {
    const previous = writeQueues.get(jobId) || Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    const tracked = next.finally(() => {
      if (writeQueues.get(jobId) === tracked) writeQueues.delete(jobId);
    });
    writeQueues.set(jobId, tracked);
    return tracked;
  }

  async function readItems(filename) {
    try {
      const lines = (await readFile(filename, 'utf8')).split(/\r?\n/).filter(Boolean);
      const records = [];
      const seen = new Set();
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          if (item?.id && !seen.has(item.id)) { seen.add(item.id); records.push(item); }
        } catch { /* Ignore a torn final JSONL line after an interrupted process. */ }
      }
      return records;
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  return {
    async save(job, added = []) {
      const records = job._needsItemMigration ? job.snapshot.items : added;
      job._needsItemMigration = false;
      return enqueue(job.id, async () => {
        const directory = path.join(jobsDir, job.id);
        await mkdir(directory, { recursive: true });
        if (records.length) {
          const unique = [...new Map(records.filter((item) => item?.id).map((item) => [item.id, item])).values()];
          if (unique.length) await appendFile(path.join(directory, 'items.jsonl'), `${unique.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
        }
        await atomicJson(path.join(directory, 'meta.json'), publicJob(job));
      });
    },
    async loadAll() {
      try {
        const ids = await readdir(jobsDir, { withFileTypes: true });
        const loaded = [];
        for (const entry of ids) {
          if (!entry.isDirectory()) continue;
          try {
            const directory = path.join(jobsDir, entry.name);
            const files = await readdir(directory);
            await Promise.all(files.filter((file) => file.endsWith('.tmp')).map((file) => unlink(path.join(directory, file)).catch(() => {})));
            let raw;
            let legacy = false;
            try { raw = await readFile(path.join(directory, 'meta.json'), 'utf8'); }
            catch (error) {
              if (error?.code !== 'ENOENT') throw error;
              raw = await readFile(path.join(directory, 'manifest.json'), 'utf8');
              legacy = true;
            }
            const job = JSON.parse(raw);
            if (!job?.id || !job.snapshot) continue;
            job.snapshot.items = legacy ? (job.snapshot.items || []) : await readItems(path.join(directory, 'items.jsonl'));
            if (legacy) job._needsItemMigration = true;
            // A process cannot safely continue an in-flight request after restart.
            if (job.status === 'running' || job.status === 'pausing') {
              job.status = 'paused';
              job.phase = 'paused';
            }
            loaded.push(job);
          } catch { /* Skip incomplete atomic-write remnants. */ }
        }
        return loaded;
      } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
      }
    }
  };
}
