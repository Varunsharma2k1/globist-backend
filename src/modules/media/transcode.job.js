/**
 * Transcode worker (HLD: FFmpeg -> HLS 240/480/720p + thumbnail).
 *
 * If `ffmpeg` is on PATH it produces HLS renditions and a thumbnail in the
 * media bucket. Otherwise it "passes through": copies the original into
 * media/ and marks the reel ready with an MP4 mediaUrl — so uploads work in
 * dev without FFmpeg installed. Images always pass through.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { pipeline } = require('stream/promises');
const env = require('../../config/env');
const storage = require('../../infra/storage');
const logger = require('../../infra/logger');
const { enqueue, QUEUES } = require('../../infra/queue');
const Reel = require('../reels/reel.model');
const feed = require('../feed/feed.service');

// Each rendition is named by its SHORT side, like "720p" on Instagram or
// YouTube: a vertical 720p reel is 720×1280, a landscape one 1280×720.
// `maxrate` (kbit/s) caps the bitrate on busy shots (see X264 below).
// The biggest one the upload allows is the file the app plays; Instagram
// plays reels at 1080×1920 too.
// The caps are generous for travel video: waves, leaves, crowds and fast
// pans are the hardest shots to encode, and a low cap turns them to mush.
// Calm shots stay far below the cap anyway (CRF decides, see X264).
const RENDITIONS = [
  { name: '240p', short: 240, maxrate: 500 },
  { name: '480p', short: 480, maxrate: 2000 },
  { name: '720p', short: 720, maxrate: 4500 },
  { name: '1080p', short: 1080, maxrate: 8000 },
];
const hasFfmpeg = () => spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
// zscale (libzimg) is needed for proper HDR -> SDR tone mapping. Static
// FFmpeg builds (use one on the server) have it; some Homebrew builds don't.
const hasZscale = () =>
  /\bzscale\b/.test(spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).stdout || '');

/** First video stream of `file` as ffprobe JSON ({} if ffprobe rejects the query). */
function probeStream(file, entries) {
  const r = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'json', file],
    {
      encoding: 'utf8',
    }
  );
  try {
    return JSON.parse(r.stdout || '{}').streams?.[0] || {};
  } catch {
    return {};
  }
}

/** Video stream info: size after rotation, and whether it is HDR / 10-bit. */
function probe(file) {
  const basic = 'stream=width,height,pix_fmt,color_transfer,color_primaries';
  // Phones store portrait video as landscape + a "rotate 90°" flag. Newer
  // ffprobe reports it as side data; older ones (4.x) reject that query and
  // only have the `rotate` tag, so fall back instead of losing the size.
  let st = probeStream(file, `${basic}:stream_side_data=rotation`);
  if (!st.width) st = probeStream(file, `${basic}:stream_tags=rotate`);
  const sideRotation = st.side_data_list?.find((d) => d.rotation !== undefined)?.rotation;
  const rotation = Math.abs(Number(sideRotation ?? st.tags?.rotate ?? 0));
  const rotated = rotation === 90 || rotation === 270;
  return {
    width: rotated ? st.height : st.width,
    height: rotated ? st.width : st.height,
    hdr: ['smpte2084', 'arib-std-b67'].includes(st.color_transfer) || st.color_primaries === 'bt2020',
    tenBit: /10|12/.test(st.pix_fmt || ''),
  };
}

/**
 * Video filter that makes ANY phone recording playable on ANY phone:
 * HDR (iPhone/Pixel/Samsung "HDR video", HLG or PQ, 10-bit BT.2020) is tone
 * mapped to normal SDR BT.709, and everything ends up 8-bit 4:2:0 — budget
 * Android decoders (e.g. Redmi A-series) can't play 10-bit at all.
 */
function videoFilter(info, short, zscale) {
  // Scale the SHORT side to `short` (-2 = keep the aspect ratio, even number).
  // A vertical phone video has width < height, so its width is the short side.
  const portrait = (info.width || 0) < (info.height || 0);
  const scale = portrait ? `scale=${short}:-2:flags=lanczos` : `scale=-2:${short}:flags=lanczos`;
  if (info.hdr && zscale) {
    return `zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,${scale}`;
  }
  // No zscale: still force 8-bit SDR (colours slightly flatter on HDR input, but it plays everywhere).
  return `${scale},format=yuv420p`;
}

/** [width, height] after videoFilter scales the short side to `short` (even numbers, like -2). */
function outputSize(info, short) {
  const w = info.width || 9;
  const h = info.height || 16;
  const even = (n) => 2 * Math.round(n / 2);
  return w < h ? [short, even((short * h) / w)] : [even((short * w) / h), short];
}

// H.264 High@4.0, 8-bit: plays on every phone. How it's tuned for quality:
//  - "capped CRF": `-crf` asks for a constant QUALITY, so calm shots use few
//    bits and busy ones (waves, leaves, fast pans) get more, up to the
//    rendition's maxrate. A fixed bitrate wastes bits on calm shots and
//    smears busy ones.
//  - CRF 20: better than x264's default (23); sharp on a phone held close.
//    Each step down is ~12% bigger files; below ~18 nobody sees a difference.
//  - preset "medium": x264's standard trade-off. Slower than "veryfast"
//    (~2x), but noticeably sharper at the same file size.
//  - at most 30 fps: 60 fps phone video would split the same bits over twice
//    the frames. Short-video apps play reels at 30.
//  - a keyframe every 2 s exactly, in every rendition, so HLS segments line
//    up and a player can switch quality between them.
const X264 = [
  '-c:v',
  'libx264',
  '-preset',
  'medium',
  '-crf',
  '20',
  '-profile:v',
  'high',
  '-level',
  '4.0',
  '-pix_fmt',
  'yuv420p',
  '-fpsmax',
  '30',
  '-force_key_frames',
  'expr:gte(t,n_forced*2)',
  '-sc_threshold',
  '0',
  '-color_primaries',
  'bt709',
  '-color_trc',
  'bt709',
  '-colorspace',
  'bt709',
  // Memory: the worker has 512 MB. x264's default (a thread per CPU it sees,
  // 40-frame lookahead) peaked at ~860 MB on a 4K upload; this is ~310 MB.
  '-threads',
  '2',
  '-x264-params',
  'rc-lookahead=20',
];
// Decode the input with one thread (goes BEFORE `-i`): 4K decoding with many
// threads holds many big frames in memory at once.
const DECODE = ['-threads', '1'];
// Bitrate cap for one rendition, plus the matching decoder buffer.
const rateArgs = (r) => ['-maxrate', `${r.maxrate}k`, '-bufsize', `${r.maxrate * 2}k`];
const AAC = ['-c:a', 'aac', '-b:a', '128k', '-ac', '2'];
// A tape posted with "Sound off" gets no audio track at all ("-an"), so the
// sound can't come back in any player, download or share.
const audioArgs = (muted) => (muted ? ['-an'] : AAC);

const run = (args) =>
  new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.slice(-500)}`))));
  });

async function uploadDir(dir, prefix) {
  for (const f of await fs.promises.readdir(dir)) {
    const type = f.endsWith('.m3u8')
      ? 'application/vnd.apple.mpegurl'
      : f.endsWith('.ts')
        ? 'video/mp2t'
        : f.endsWith('.mp4')
          ? 'video/mp4'
          : 'image/jpeg';
    await storage.putObject({
      key: `${prefix}/${f}`,
      body: await fs.promises.readFile(path.join(dir, f)),
      contentType: type,
      bucket: 'media',
    });
  }
}

/** HLS renditions + master playlist into `out` (step 2 of processTranscodeJob). */
async function writeHls({ out, topMp4, top, renditions, info, sdr, zscale, muted }) {
  const hls = (name) => [
    '-hls_time',
    '4',
    '-hls_playlist_type',
    'vod',
    '-hls_segment_filename',
    path.join(out, `${name}_%03d.ts`),
    path.join(out, `${name}.m3u8`),
  ];
  await run(['-i', topMp4, '-c', 'copy', ...hls(top.name)]);
  for (const r of renditions.slice(0, -1)) {
    await run([
      ...DECODE,
      '-i',
      topMp4,
      '-vf',
      videoFilter(sdr, r.short, zscale),
      ...X264,
      ...rateArgs(r),
      ...audioArgs(muted),
      ...hls(r.name),
    ]);
  }
  // No audio track -> don't promise one (mp4a) to the player.
  const codecs = muted ? 'avc1.640028' : 'avc1.640028,mp4a.40.2';
  const master = [
    '#EXTM3U',
    ...renditions.flatMap((r) => {
      const [w, h] = outputSize(info, r.short);
      return [
        `#EXT-X-STREAM-INF:BANDWIDTH=${(r.maxrate + 128) * 1000},RESOLUTION=${w}x${h},CODECS="${codecs}"`,
        `${r.name}.m3u8`,
      ];
    }),
  ].join('\n');
  await fs.promises.writeFile(path.join(out, 'master.m3u8'), master);
}

async function processTranscodeJob({ data }) {
  const { reelId, key, force } = data;
  const reel = await Reel.findById(reelId);
  if (!reel || (reel.status === 'ready' && !force)) return;
  const wasReady = reel.status === 'ready'; // a re-encode of a live reel

  const ext = path.extname(key);
  const isVideo = ['.mp4', '.mov'].includes(ext);
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tt-'));
  const input = path.join(work, `in${ext}`);
  try {
    await pipeline(await storage.getObjectStream({ key, bucket: 'raw' }), fs.createWriteStream(input));
    // Every encode gets its own folder: reels/<id>/<encode>/1080p.mp4.
    // Files are served as "never changes, cache for a year", so a re-encode
    // must use NEW URLs, or phones and the CDN keep showing the old video.
    const reelFolder = `reels/${reelId}/`;
    const oldKeys = await storage.listKeys({ prefix: reelFolder });
    const prefix = `${reelFolder}${Date.now().toString(36)}`;

    if (isVideo && hasFfmpeg()) {
      const out = path.join(work, 'hls');
      await fs.promises.mkdir(out);
      const info = probe(input);
      const zscale = hasZscale();
      if (info.hdr && !zscale)
        logger.warn('HDR upload but ffmpeg has no zscale; converting without tone mapping', { reelId });
      // Never upscale: keep renditions at or below the source's short side.
      const shortSide = Math.min(info.width || 720, info.height || 720);
      const renditions = RENDITIONS.filter((r, i) => i === 0 || r.short <= shortSide);
      const top = renditions[renditions.length - 1];

      // 1. The file the app plays: ONE progressive MP4 at the top rendition.
      //    Short reels start faster this way (one request, no playlist round
      //    trips) and never shimmer between qualities. `+faststart` puts the
      //    index at the front so playback begins while the rest downloads.
      const topMp4 = path.join(out, `${top.name}.mp4`);
      await run([
        ...DECODE,
        '-i',
        input,
        '-vf',
        videoFilter(info, top.short, zscale),
        ...X264,
        ...rateArgs(top),
        ...audioArgs(reel.muted),
        '-movflags',
        '+faststart',
        topMp4,
      ]);

      const sdr = { ...info, hdr: false };

      // 2. HLS for adaptive streaming, only with TRANSCODE_HLS=true. Off by
      //    default: the app plays the MP4 above, and HLS copies would store
      //    every reel ~2.5 times over. (When on: the top rendition is the MP4
      //    cut into 4 s pieces with no second encode; smaller ones are made
      //    from that MP4, which is quicker than decoding a 4K upload again.)
      if (env.transcodeHls) await writeHls({ out, topMp4, top, renditions, info, sdr, zscale, muted: reel.muted });

      // 3. Thumbnail = the video's FIRST frame (Instagram's default cover).
      //    The app shows it until the video draws that same frame, so the
      //    switch from picture to video is invisible. Same size as the video
      //    (up to 1080p) so the picture isn't softer than the video after it.
      await run([
        '-i',
        topMp4,
        '-frames:v',
        '1',
        '-vf',
        videoFilter(sdr, top.short, zscale),
        '-q:v',
        '2',
        path.join(out, 'thumb.jpg'),
      ]);
      await uploadDir(out, prefix);
      reel.hlsUrl = env.transcodeHls ? storage.publicUrl(`${prefix}/master.m3u8`) : '';
      reel.thumbnailUrl = storage.publicUrl(`${prefix}/thumb.jpg`);
      reel.mediaUrl = storage.publicUrl(`${prefix}/${top.name}.mp4`);
    } else {
      if (isVideo) {
        // Dev only (the Docker image installs FFmpeg): the phone's original
        // file is served as is (a "Sound off" tape keeps its audio track
        // here, but the app still plays it silent: see reel.muted). Full size, but no 1080p version, no cover
        // picture, and HDR / 10-bit phone video won't play on budget phones.
        logger.warn('ffmpeg not installed: serving the original upload unconverted (install ffmpeg for 1080p)', {
          reelId,
        });
      }
      const outKey = `${prefix}/original${ext}`;
      await storage.putObject({
        key: outKey,
        body: await fs.promises.readFile(input),
        contentType: isVideo ? 'video/mp4' : 'image/jpeg',
        bucket: 'media',
      });
      reel.mediaUrl = storage.publicUrl(outKey);
    }
    reel.status = 'ready';
    await reel.save();
    await feed.onReelReady(reel); // into the feed now (never throws)
    logger.info('reel ready', { reelId, hls: Boolean(reel.hlsUrl) });

    // A re-encode: the reel now points at the new folder, so delete the old
    // files. (If this fails they're just unused files; never fail the job.)
    await storage
      .deleteKeys({ keys: oldKeys })
      .catch((err) => logger.warn('could not delete old reel files', { reelId, err: err.message }));
  } catch (err) {
    // A failed re-encode leaves a live reel as it was (its old files are
    // still there); only a new upload is marked failed.
    if (!wasReady) {
      reel.status = 'failed';
      await reel.save();
    }
    throw err;
  } finally {
    fs.promises.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

// ── Queueing, and recovering lost jobs ────────────────────────────────
// Each reel's transcode job has a fixed id. BullMQ ignores a job whose id
// is already queued, running, or kept as done/failed, so queueing the same
// reel twice never encodes it twice at once.
const jobIdFor = (reelId) => `transcode-${reelId}`; // BullMQ ids can't contain ":"

/** Queue the transcode of a just-posted reel. */
function queueTranscode(reel) {
  return enqueue(
    QUEUES.TRANSCODE,
    'transcode',
    { reelId: String(reel._id), key: reel.rawKey },
    { jobId: jobIdFor(reel._id) }
  );
}

const STUCK_AFTER_MS = 15 * 60 * 1000; // a normal transcode takes a few minutes
const LOOK_BACK_MS = 24 * 60 * 60 * 1000; // older ones are left to scripts/retranscode.js

/**
 * Worker (each minute): reels stuck in 'processing' because their job was
 * lost, e.g. Redis restarted and emptied the queue (it keeps no copy on the
 * free plan). Queue them again. A reel whose job is merely waiting in a long
 * queue is untouched: its job id is still taken, so BullMQ skips the add.
 * Only with Redis: without it, jobs run inside the API and can't be checked.
 * @returns {Promise<number>} how many were queued again
 */
async function requeueStuck() {
  if (!env.features.redis) return 0;
  const now = Date.now();
  const stuck = await Reel.find({
    status: 'processing',
    createdAt: { $lt: new Date(now - STUCK_AFTER_MS), $gt: new Date(now - LOOK_BACK_MS) },
    rawKey: { $type: 'string' },
  })
    .select('_id rawKey')
    .limit(50)
    .lean();
  for (const reel of stuck) await queueTranscode(reel);
  return stuck.length;
}

module.exports = {
  processTranscodeJob,
  queueTranscode,
  requeueStuck,
  _internal: { probe, videoFilter, outputSize, audioArgs, RENDITIONS, X264, hasZscale },
};
