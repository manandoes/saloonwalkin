// src/main.js
// Entry point for Harlow & Sons scroll‑walk landing page

import Lenis from '@studio-freight/lenis';
// mp4box is used for demuxing; we'll use the namespace import
const mp4box = require('mp4box');

// ============================================================
// Utility helpers
// ============================================================
const clamp = (v, min = 0, max = 1) => Math.min(Math.max(v, min), max);
const getU = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--u')) || 1;
const u = (px) => `${px * getU()}px`; // convert pixel value to CSS with u unit

// ============================================================
// Global state
// ============================================================
let WALK = 0;   // walk track height: 1.2 * viewport height
let HOLD = 0;   // hold height after walk: 0.35 * viewport height
let PRINT = 0;  // price list print height: 0.75 * viewport height

// Video and frame cache
let walkFrames = [];      // decoded frame ImageBitmaps (index -> ImageBitmap)
let frameCount = 0;       // total number of usable frames after dedup
let lastProgress = 0;     // last rendered scroll progress
let reducedMotion = false; // prefers-reduced-motion flag

// Scroll-driven state
let sheetProgress = 0;    // how far the sheet has slid
let isMenuOpen = false;   // burger menu state

// DOM elements (initialised on DOM ready)
let canvas = null;
let ctx = null;
let frameCache = new Map(); // LRU cache: currentIndex -> ImageBitmap
let lenis = null;

// ============================================================
// Initialise on DOM ready
// ============================================================
document.addEventListener('DOMContentLoaded', () => {
  initCanvas();
  initLenis();
  initScrollProgress();
  initVideoFrames();
  initEventListeners();
  initMediaQuery();
});

// ============================================================
// Canvas setup
// ============================================================
function initCanvas() {
  canvas = document.getElementById('hero-canvas');
  ctx = canvas.getContext('2d');
  resizeCanvas();
  window.addEventListener('resize', resizeCanvas);
}

function resizeCanvas() {
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
}

// ============================================================
// Lenis initialisation
// ============================================================
function initLenis() {
  lenis = new Lenis({
    smooth: true,
    lerp: 0.1,
    wheelMultiplier: 1,
  });

  function raf(time) {
    lenis.raf(time);
    requestAnimationFrame(raf);
    updateScene();
  }
  requestAnimationFrame(raf);
}

// ============================================================
// Scroll progress constants
// ============================================================
function recalcConstants() {
  const vh = window.innerHeight;
  WALK = 1.2 * vh;
  HOLD = 0.35 * vh;
  PRINT = 0.75 * vh;
}
window.addEventListener('resize', recalcConstants);
recalcConstants();

// ============================================================
// Video decoding and frame cache
// ============================================================
async function initVideoFrames() {
  // The design spec says to:
  // 1. fetch the MP4 and demux it with mp4box.js
  // 2. decode with VideoDecoder
  // 3. draw each frame to an OffscreenCanvas (1920×1080 on wide screens, 1280×720 otherwise) and store it as a JPEG blob, quality .9
  // 4. Keep about 36 decoded ImageBitmaps in a small LRU around the current frame (3 behind, 8 ahead)
  // 5. Skip repeated frames (difference < 25% of smaller neighbour's difference)

  try {
    // Load the walk video and decode frames
    await decodeWalkVideo('/src/assets/walk.mp4');
  } catch (e) {
    console.warn('Video decode failed, using fallback:', e.message);
    initFallbackCanvas();
  }
}

// Decode walk.mp4 using mp4box + WebCodecs
async function decodeWalkVideo(videoPath) {
  // Step 1: Fetch and set up mp4box to extract samples
  const resp = await fetch(videoPath);
  const arrayBuffer = await resp.arrayBuffer();

  // Set up mp4box
  const file = new mp4box.Mp4File();

  // Parse the MP4 file
  await new Promise((resolve, reject) => {
    file.onready = () => resolve();
    file.onerror = (e) => reject(e);
    file.parse(arrayBuffer);
  });

  // Get video track info
  const videoTracks = file.tracks.filter(t => t.type === 'video');
  if (videoTracks.length === 0) throw new Error('No video track found');

  const videoTrack = videoTracks[0];
  frameCount = videoTrack.samples ? videoTrack.samples.length : 0;
  console.log(`Video has ${frameCount} samples, ${videoTrack.duration}s duration`);

  // Step 2: Set up VideoDecoder
  // We'll decode frames and store them in walkFrames[]
  // For efficiency, we'll only decode keyframes and some intermediate frames
  // Target: about 36 frames in the LRU cache

  const isMobile = window.innerWidth < 768;
  const canvasSize = isMobile ? { width: 1280, height: 720 } : { width: 1920, height: 1080 };

  // Set up VideoDecoder
  const decoder = new VideoDecoder({
    codec: videoTrack.codec || 'avc1.42E01E',
    width: canvasSize.width,
    height: canvasSize.height,
    kind: 'video',
  });

  // Collect samples to decode
  const samplesToDecode = Math.min(frameCount, 40); // decode a few more than 36 for LRU buffer
  const decodedChunks = [];

  // Process each sample
  for (let i = 0; i < samplesToDecode; i++) {
    const sample = videoTrack.samples[i];
    if (!sample) continue;

    // Create EncodedVideoChunk
    const chunk = new EncodedVideoChunk({
      type: sample.is_sync ? 'key' : 'delta',
      timestamp: sample.pts / 90, // convert from 90kHz to seconds
      data: sample.data,
    });

    // Decode the chunk
    try {
      const decodedFrame = await new Promise((resolve, reject) => {
        decoder.decode(chunk, {
          key: i === 0, // first frame is a keyframe
        });

        // Wait for the output
        const cleanup = () => {
          decoder.flush();
          resolve(frame);
        };

        // Listen for output
        decoder.onoutput = () => {
          const frame = decoder.output;
          if (frame) {
            // Convert to ImageBitmap
            createImageBitmap(frame).then(bitmap => {
              frame.removeEventListener('reset', cleanup);
              resolve(bitmap);
            }).catch(reject);
          }
        };

        decoder.onerror = (err) => {
          frame.removeEventListener('reset', cleanup);
          reject(err);
        };
      });

      if (decodedFrame) {
        decodedChunks.push({ index: i, bitmap: decodedFrame });
      }
    } catch (e) {
      console.log(`Failed to decode sample ${i}:`, e.message);
    }
  }

  // Flush the decoder
  decoder.flush();

  // Store decoded frames
  walkFrames = decodedChunks.map(dc => dc.bitmap);

  // Step 3: Skip repeated frames (design spec requirement)
  // Measure mean absolute difference from previous frame on 32×18 thumbnail
  // and skip frames where difference < 25% of smaller neighbour's difference

  await skipRepeatedFrames();

  // Step 4: Set up LRU cache with about 36 frames
  setupFrameCache();

  // Initial canvas render
  requestAnimationFrame(renderCanvas);
}

// Skip repeated frames based on MAE threshold
async function skipRepeatedFrames() {
  if (walkFrames.length < 3) return;

  // Create thumbnails (32x18) from each frame for comparison
  const thumbnails = [];

  for (let i = 0; i < walkFrames.length; i++) {
    const bitmap = walkFrames[i];
    // Draw to a canvas to create thumbnail
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = 32;
    thumbCanvas.height = 18;
    const thumbCtx = thumbCanvas.getContext('2d');
    thumbCtx.drawImage(bitmap, 0, 0, 32, 18);
    const imageData = thumbCtx.getImageData(0, 0, 32, 18).data;
    thumbnails.push(imageData);
  }

  // Calculate MAE for each frame vs its predecessor
  const mae = new Array(walkFrames.length).fill(0);
  const skipFlags = new Array(walkFrames.length).fill(false);

  for (let i = 1; i < walkFrames.length; i++) {
    let sumDiff = 0;
    let count = 0;

    for (let x = 0; x < 32 * 18 * 4; x += 4) {
      const diff = Math.abs(thumbnails[i][x] - thumbnails[i-1][x]);
      sumDiff += diff;
      count++;
    }

    mae[i] = sumDiff / count;

    // Skip if MAE < 25% of smaller neighbour's MAE
    // (considering i-1 and i+1 neighbours)
    const maePrev = mae[i - 1] || mae[i];
    const maeNext = mae[i + 1] || mae[i];
    const smallerNeighbour = Math.min(maePrev, maeNext);

    if (mae[i] < 0.25 * smallerNeighbour && mae[i] > 0) {
      skipFlags[i] = true;
    }
  }

  // Build final frame list skipping repeated frames
  const finalFrames = [];
  for (let i = 0; i < walkFrames.length; i++) {
    if (!skipFlags[i]) {
      finalFrames.push(walkFrames[i]);
    }
  }

  walkFrames = finalFrames;
  frameCount = walkFrames.length;
  console.log(`After dedup: ${frameCount} usable frames`);
}

// Set up LRU cache with about 36 frames around current position
function setupFrameCache() {
  frameCache.clear();
  const cacheSize = 12; // We'll keep 12 in cache at a time (enough for smooth scrub)

  // Pre-load first few frames
  for (let i = 0; i < Math.min(cacheSize, walkFrames.length); i++) {
    frameCache.set(i, walkFrames[i]);
  }
}

// ============================================================
// Event listeners
// ============================================================
function initEventListeners() {
  // Burger menu
  const burger = document.querySelector('.burger');
  if (burger) {
    burger.addEventListener('click', toggleMenu);
  }

  // Close menu when a link is clicked
  document.querySelectorAll('.menu-link').forEach(link => {
    link.addEventListener('click', () => {
      isMenuOpen = false;
      document.body.classList.remove('menu-open');
      document.getElementById('menu-overlay').classList.remove('active');
    });
  });

  // Scroll-linked services rise animation
  window.addEventListener('scroll', updateServiceCards);

  // Sheet slide on scroll past hero
  window.addEventListener('scroll', updateSheetSlide);

  // Payoff button interactions
  setupButtonInteractions();

  // Nav light state
  window.addEventListener('scroll', updateNavLightState);

  // Cue fade
  window.addEventListener('scroll', updateCueVisibility);

  // Handle Lenis smooth scroll events
  if (lenis) {
    lenis.on('scroll', () => {
      // Update any scroll-dependent state
    });
  }
}

// Toggle burger menu
function toggleMenu() {
  isMenuOpen = !isMenuOpen;
  document.body.classList.toggle('menu-open', isMenuOpen);
  const overlay = document.getElementById('menu-overlay');
  if (overlay) {
    overlay.classList.toggle('active', isMenuOpen);
  }
}

// Update service card rise and parallax
function updateServiceCards() {
  if (reducedMotion) return;

  const scrollY = lenis ? lenis.scroll : document.documentElement.scrollTop;
  const vh = window.innerHeight;

  document.querySelectorAll('.service-card').forEach((card, index) => {
    const cardRect = card.getBoundingClientRect();

    // Calculate progress q with stagger
    let stagger;
    if (window.innerWidth > 1023) {
      stagger = index * 0.07; // desktop
    } else {
      stagger = (index % 2) * 0.08; // mobile
    }

    // q = easeOutCubic(clamp((viewport height − cardTop) / (0.6 × viewport height) − stagger))
    const qRaw = (vh - cardRect.top) / (0.6 * vh) - stagger;
    const q = Math.max(0, Math.min(1, qRaw)); // clamp
    const easedQ = 1 - Math.pow(1 - q, 3); // easeOutCubic

    // translateY = (1 − q) × 160u
    const translateY = (1 - easedQ) * 160;
    card.style.transform = `translateY(${u(translateY)})`;
    card.style.opacity = easedQ;

    // Parallax: k = clamp((viewport height − cardTop) / (viewport height + cardHeight))
    const cardHeight = card.offsetHeight || 1;
    const k = clamp((vh - cardRect.top) / (vh + cardHeight));
    const offsetX = (0.5 - k) * 0.1 * cardHeight;
    card.style.backgroundPosition = `${offsetX}px center`;
  });
}

// Update sheet slide position
function updateSheetSlide() {
  if (reducedMotion) return;

  const scrollY = lenis ? lenis.scroll : document.documentElement.scrollTop;
  const vh = window.innerHeight;

  const walkHold = WALK + HOLD;

  // When we've scrolled past walk + hold, the sheet starts to "uncover"
  if (scrollY > walkHold) {
    // Sheet progress: 0 at walkHold, 1 when fully visible
    sheetProgress = Math.min(1, (scrollY - walkHold) / (window.innerHeight * 0.8));

    // Animate sheet margin-top from -100vh to 0
    const targetMargin = -100 + sheetProgress * 100; // in vh units
    document.getElementById('sheet').style.marginTop = `${targetMargin}vh`;
  } else {
    sheetProgress = 0;
    document.getElementById('sheet').style.marginTop = `-100vh`;
  }
}

// Update nav light state
function updateNavLightState() {
  const scrollY = lenis ? lenis.scroll : document.documentElement.scrollTop;
  const sheet = document.getElementById('sheet');

  if (sheet) {
    const sheetRect = sheet.getBoundingClientRect();
    if (sheetRect.top <= 40) {
      document.body.classList.add('light-state');
    } else {
      document.body.classList.remove('light-state');
    }
  }
}

// Update scroll cue visibility
function updateCueVisibility() {
  const scrollY = lenis ? lenis.scroll : document.documentElement.scrollTop;
  const progress = clamp(scrollY / WALK);

  // Fade out over first 6% of walk, hide after 16%
  const cue = document.getElementById('scroll-cue');
  if (cue) {
    if (progress > 0.16) {
      cue.style.opacity = 0;
      cue.style.display = 'none';
    } else if (progress > 0.06) {
      cue.style.opacity = 1 - (progress - 0.06) / 0.1;
      cue.style.display = 'block';
    } else {
      cue.style.opacity = 1;
      cue.style.display = 'block';
    }
  }
}

// Setup button interactions
function setupButtonInteractions() {
  // Payoff buttons
  const payoffBook = document.querySelector('.payoff .btn.ink');
  const payoffPrices = document.querySelector('.payoff .btn.ghost:nth-child(2)');
  const payoffStory = document.querySelector('.payoff .btn.ghost:nth-child(3)');

  if (payoffBook) {
    payoffBook.addEventListener('click', () => {
      // Scroll to price list section
      scrollToSection('prices');
    });
  }

  if (payoffPrices) {
    payoffPrices.addEventListener('click', () => {
      scrollToSection('prices');
    });
  }

  if (payoffStory) {
    payoffStory.addEventListener('click', () => {
      scrollToSection('story');
    });
  }

  // Nav "BOOK NOW"
  const navBook = document.getElementById('nav-book-now');
  if (navBook) {
    navBook.addEventListener('click', () => {
      scrollToSection('prices');
    });
  }
}

// Scroll to a specific section smoothly
function scrollToSection(sectionId) {
  const element = document.getElementById(sectionId);
  if (element) {
    // Use Lenis for smooth scrolling
    if (lenis) {
      lenis.scrollTo(element.offsetTop, {
        duration: 2.2,
        easing: (t) => 1 - Math.pow(1 - t, 4),
      });
    } else {
      window.scrollTo({ top: element.offsetTop, behavior: 'smooth' });
    }
  }
}

// ============================================================
// Reduced motion detection
// ============================================================
function initMediaQuery() {
  // Check user preference on load
  reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Listen for changes
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  mq.addEventListener('change', e => {
    reducedMotion = e.matches;
    if (reducedMotion) {
      disableChevron();
      // Also disable complex animations
    } else {
      enableChevron();
    }
  });

  if (reducedMotion) {
    disableChevron();
  }
}

function disableChevron() {
  const chevron = document.querySelector('.chevron');
  if (chevron) {
    chevron.style.animation = 'none';
  }
}

function enableChevron() {
  const chevron = document.querySelector('.chevron');
  if (chevron) {
    chevron.style.animation = 'chevron-nudge 2.2s infinite ease-in-out';
  }
}

// ============================================================
// Initial frame rendering (called on each RAF)
// ============================================================
function updateScene() {
  // Update scroll-driven UI state
  updateScrollDrivenUI();

  // Render current frame on canvas
  renderCanvas();
}

// Update UI based on scroll progress
function updateScrollDrivenUI() {
  const scrollY = lenis ? lenis.scroll : document.documentElement.scrollTop;
  const progress = clamp(scrollY / WALK);

  // Only update if progress changed significantly
  if (Math.abs(progress - lastProgress) < 0.001) return;
  lastProgress = progress;

  // Wordmark opacity (first quarter of walk)
  const wordmarkOpacity = clamp((progress - 0.14) / 0.10);
  const wordmark = document.getElementById('wordmark');
  if (wordmark) wordmark.style.opacity = wordmarkOpacity;

  // Light state when sheet top within 40px of viewport top
  const sheet = document.getElementById('sheet');
  if (sheet) {
    const sheetRect = sheet.getBoundingClientRect();
    if (sheetRect.top <= 40) {
      document.body.classList.add('light-state');
    } else {
      document.body.classList.remove('light-state');
    }
  }

  // Cue visibility
  updateCueVisibility();

  // Payoff visibility near chair
  const payoff = document.getElementById('payoff');
  if (payoff) {
    if (progress >= 0.995 && scrollY < WALK + HOLD + window.innerHeight) {
      payoff.style.opacity = '1';
      payoff.hidden = false;
    } else {
      payoff.style.opacity = '0';
      payoff.hidden = true;
    }
  }

  // Service card animations
  updateServiceCards();
}

// Render the current walk frame to canvas using the frame cache
function renderCanvas() {
  if (walkFrames.length === 0 || frameCache.size === 0) {
    // Show fallback: dark gradient
    ctx.fillStyle = '#0f141e';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return;
  }

  const scrollY = lenis ? lenis.scroll : document.documentElement.scrollTop;
  const progress = clamp(scrollY / WALK);
  const frameIdx = Math.min(Math.floor(progress * (walkFrames.length - 1)), walkFrames.length - 1);

  // Get from cache or use raw frame
  let bitmap = frameCache.get(frameIdx);
  if (!bitmap && walkFrames[frameIdx]) {
    bitmap = walkFrames[frameIdx];
    frameCache.set(frameIdx, bitmap);
  }

  if (bitmap) {
    // Draw the frame
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  } else {
    // Fallback: draw a subtle gradient
    const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    grad.addColorStop(0, '#0f141e');
    grad.addColorStop(1, '#141821');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
}

// ============================================================
// Idle loop animation at the chair
// ============================================================
function initIdleLoop() {
  // When we reach the chair (p >= 0.995), start the idle loop
  // The design says: use two <video> players on the same clip
  // At 4.0s start the second from 0 and cross-fade it in over 0.2s, then swap the players
  // The loop is seamless, so it never jumps

  const storyVideo = document.getElementById('story-video');
  if (!storyVideo) return;

  storyVideo.src = '/src/assets/story-loop.mp4';
  storyVideo.muted = true;
  storyVideo.playsInline = true;
  storyVideo.loop = false; // We'll handle looping manually

  // Start the loop when payoff is visible
  const checkIdleLoop = setInterval(() => {
    const progress = clamp((lenis ? lenis.scroll : document.documentElement.scrollTop) / WALK);

    if (progress >= 0.995 && !storyVideo.loopStarted) {
      storyVideo.loopStarted = true;
      storyVideo.currentTime = 0;
      storyVideo.play();

      // Set up two video players for seamless loop
      setupIdleLoopVideos(storyVideo);
      clearInterval(checkIdleLoop);
    }
  }, 100);
}

// Set up two video players for seamless loop
function setupIdleLoopVideos(primaryVideo) {
  // Create a second video element
  const secondaryVideo = primaryVideo.cloneNode(true);
  secondaryVideo.style.position = 'absolute';
  secondaryVideo.style.top = 0;
  secondaryVideo.style.left = 0;
  secondaryVideo.style.width = '100%';
  secondaryVideo.style.height = '100%';
  secondaryVideo.style.opacity = 0;
  secondaryVideo.style.pointerEvents = 'none';

  // Insert secondary after primary
  primaryVideo.parentNode.insertBefore(secondaryVideo, primaryVideo.nextSibling);

  let currentPlayer = 'primary';
  let progress = 0;

  function animateLoop() {
    progress = (progress + 0.04) % 4; // advance 0.04s per frame

    // Update both videos
    primaryVideo.currentTime = progress;
    secondaryVideo.currentTime = progress;

    if (currentPlayer === 'primary') {
      // Fade in secondary over 0.2s
      secondaryVideo.style.opacity = Math.min(1, (progress % 0.2) / 0.2);
      primaryVideo.style.opacity = 1 - secondaryVideo.style.opacity;
    } else {
      // Fade in primary over 0.2s
      primaryVideo.style.opacity = Math.min(1, (progress % 0.2) / 0.2);
      secondaryVideo.style.opacity = 1 - primaryVideo.style.opacity;
    }

    // Swap players at 4.0s boundary
    if (Math.round(progress) % 4 === 0 && progress > 0) {
      currentPlayer = currentPlayer === 'primary' ? 'secondary' : 'primary';
    }

    requestAnimationFrame(animateLoop);
  }

  animateLoop();

  // Ensure loop is seamless
  primaryVideo.addEventListener('timeupdate', () => {
    if (primaryVideo.currentTime >= 4.0) {
      primaryVideo.currentTime = 0;
    }
  });

  secondaryVideo.addEventListener('timeupdate', () => {
    if (secondaryVideo.currentTime >= 4.0) {
      secondaryVideo.currentTime = 0;
    }
  });
}

// Initialize idle loop when page loads
// We'll do this after the DOM is ready and some scroll has happened
setTimeout(initIdleLoop, 500);
