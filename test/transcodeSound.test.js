// "Sound off" really removes the audio: runs the real transcode job on a
// tiny video that has sound, then checks the output with ffprobe.
// Needs ffmpeg on PATH (skipped otherwise). Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const mongoose = require('mongoose');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';

const { connectDB, disconnectDB } = require('../src/infra/mongo');
const storage = require('../src/infra/storage');
const Reel = require('../src/modules/reels/reel.model');
const { processTranscodeJob } = require('../src/modules/media/transcode.job');

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const skip = hasFfmpeg ? false : 'ffmpeg not installed';

// Storage goes to a temp folder for this test, never to real cloud storage
// (a dev .env may point at R2).
const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-storage-'));
const fileOf = (bucket, key) => path.join(disk, bucket, key);
storage.putObject = async ({ key, body, bucket = 'media' }) => {
  await fs.promises.mkdir(path.dirname(fileOf(bucket, key)), { recursive: true });
  await fs.promises.writeFile(fileOf(bucket, key), body);
};
storage.getObjectStream = async ({ key, bucket = 'raw' }) => fs.createReadStream(fileOf(bucket, key));
storage.listKeys = async () => [];
storage.deleteKeys = async () => {};
storage.publicUrl = (key) => `test://${key}`;

before(async () => {
  if (!skip) await connectDB();
});
after(async () => {
  if (!skip) await disconnectDB();
  fs.rmSync(disk, { recursive: true, force: true });
});

/** Number of audio streams in a file. */
function audioStreams(file) {
  const r = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file],
    {
      encoding: 'utf8',
    }
  );
  return r.stdout.trim().split('\n').filter(Boolean).length;
}

async function transcode(muted) {
  // A 1-second 360x640 test video WITH a beep (so there's audio to remove).
  const tmp = path.join(os.tmpdir(), `tt-sound-${Date.now()}-${muted}.mp4`);
  const made = spawnSync('ffmpeg', [
    '-y',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=360x640:rate=30:duration=1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    '-shortest',
    tmp,
  ]);
  assert.equal(made.status, 0, 'could not make the test video');
  assert.equal(audioStreams(tmp), 1); // the source really has sound

  const userId = new mongoose.Types.ObjectId();
  const key = `reels/${userId}/${'a'.repeat(24)}.mp4`;
  await storage.putObject({ key, body: await fs.promises.readFile(tmp), contentType: 'video/mp4', bucket: 'raw' });
  const reel = await Reel.create({ user: userId, status: 'processing', rawKey: key, muted });

  await processTranscodeJob({ data: { reelId: String(reel._id), key } });

  const done = await Reel.findById(reel._id).lean();
  assert.equal(done.status, 'ready');
  return fileOf('media', done.mediaUrl.replace('test://', ''));
}

test('Sound off: the posted video has NO audio track', { skip }, async () => {
  assert.equal(audioStreams(await transcode(true)), 0);
});

test('Sound on: the posted video keeps its audio', { skip }, async () => {
  assert.equal(audioStreams(await transcode(false)), 1);
});
