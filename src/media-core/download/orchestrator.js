import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import { DownloadMethodError, UserFacingError, userError, redactSensitive } from "../utils/errors.js";
import { assertPublicHttpUrl } from "../utils/security.js";
import { log } from "../utils/logger.js";
import { classifySource, planEngines } from "./planner.js";
import { recoverArtifact, validateArtifact } from "./artifact.js";
import { commitMediaCollection, validateMediaCollection, collectionFailure } from "./collection.js";
import { downloadDirectHttp } from "./engines/directHttp.js";
import { downloadWithYtDlp } from "./engines/ytDlp.js";
import { downloadWithCobalt } from "./engines/cobalt.js";
import { downloadWithYouTubeJs } from "./engines/youtubeJs.js";
import { downloadWithGalleryDl } from "./engines/galleryDl.js";
import { downloadFromPageMetadata } from "./engines/pageMetadata.js";
import { downloadWithGrabfy } from "./engines/grabfy.js";
import { downloadWithInstagramProxy } from "./engines/instagramProxy.js";
import { downloadFromRedditEmbed } from "./engines/redditEmbed.js";
import { downloadWithRedditProxy } from "./engines/redditProxy.js";

const DEFAULT_ENGINES = new Map([
    ["grabfy", downloadWithGrabfy],
    ["direct-http", downloadDirectHttp],
    ["yt-dlp", downloadWithYtDlp],
    ["cobalt", downloadWithCobalt],
    ["youtube-js", downloadWithYouTubeJs],
    ["gallery-dl", downloadWithGalleryDl],
    ["page-metadata", downloadFromPageMetadata],
    ["instagram-proxy", downloadWithInstagramProxy],
    ["reddit-embed", downloadFromRedditEmbed],
    ["reddit-proxy", downloadWithRedditProxy],
]);

function compactEngineError(message) {
    const detail = redactSensitive(message || "Unknown engine failure")
        .replace(/\s+/g, " ")
        .trim();

    if (/you(?:'|’)ve been blocked by network security/i.test(detail)) {
        return "The source blocked this server's network address.";
    }

    return detail.length > 800 ? `${detail.slice(0, 797)}...` : detail;
}

function publicFailure(rawUrl, attempts, outputType) {
    const messages = attempts.map((attempt) => attempt.error).join(" ");
    const engines = [...new Set(attempts.map((attempt) => attempt.engine))].join(", ");
    const source = classifySource(rawUrl);

    if (attempts.length === 0) {
        return "No download engine is enabled for this URL. Check DISABLED_ENGINES and engine configuration.";
    }

    if (/FFmpeg|FFprobe/i.test(messages) && /not installed|unavailable|ENOENT/i.test(messages)) {
        return "FFmpeg or FFprobe is unavailable. Reinstall dependencies or configure FFMPEG_PATH and FFPROBE_PATH.";
    }

    if (/gallery-dl is unavailable/i.test(messages) && attempts.length === 1) {
        return "gallery-dl is unavailable. Set GALLERY_DL_PATH to an installed binary, or use the Worker Docker image.";
    }

    if (outputType !== "auto" && /contains image media, not video|returned image media/i.test(messages)) {
        return "The source is an image. Choose image output and try again.";
    }

    if (source.instagramStory) {
        return "Instagram did not return the requested story. It may have expired or may not be accessible.";
    }

    if (source.instagram && /account authentication|cookies|login required/i.test(messages)) {
        return "Could not retrieve media from this source. Try another link or try again later.";
    }

    if (
        source.tiktok &&
        attempts.some(
            ({ engine, error }) =>
                (engine === "yt-dlp" && /^ERROR: \[TikTok\] \d+: Video not available, status code 10231\b/i.test(error)) ||
                (engine === "gallery-dl" && /^\[tiktok\]\[error\] Region locked\b/i.test(error)),
        )
    ) {
        return "TikTok restricts access to this post from the worker's region.";
    }

    if (/HTTP (?:Error )?403|forbidden|blocked this server's network address|your IP address is blocked/i.test(messages)) {
        return "This source blocked automated access from the worker's network address, and no enabled engine could extract its media. Try a direct media URL or another source.";
    }

    if (/unsupported url|no suitable extractor/i.test(messages)) {
        return "This site or URL is not supported by the enabled download engines.";
    }

    if (/rate.?limit|too many requests|HTTP 429/i.test(messages)) {
        return "The source or a configured download service is rate-limiting requests. Try again later.";
    }

    const outputLabel = outputType === "auto" ? "media" : outputType;

    return `No playable ${outputLabel} came back after trying: ${engines}. The post may be unavailable, expired, or unsupported.`;
}

/**
 * Downloads media from a public HTTP URL using the configured engine fallback plan.
 * @param {string} rawUrl - The media URL to download.
 * @param {string} jobDir - Directory where the downloaded artifact is committed.
 * @param {Object} [options] - Download settings, including output type, size limit, engine plan, cancellation signal, and status callback.
 * @return {Promise<Object>} The committed artifact and download metadata, including the selected method, attempt history, and recovery status.
 * @throws {Error} If the URL is invalid, the operation is cancelled, or all download engines fail.
 */
export async function downloadMedia(rawUrl, jobDir, options = {}) {
    options.signal?.throwIfAborted();
    await assertPublicHttpUrl(rawUrl, { signal: options.signal });
    const outputType = options.outputType ?? "video";
    const maxBytes = options.maxBytes ?? config.maxDownloadBytes;
    const engineRegistry = options.engines ?? DEFAULT_ENGINES;
    const plan = options.plan ?? planEngines(rawUrl, outputType);
    const attempts = [];
    let silentFallback = null;
    let expectedItems = 1;

    async function commitResult(artifact, method, metadata, recovered) {
        options.signal?.throwIfAborted();

        return {
            ...(await commitMediaCollection(artifact, jobDir)),
            method,
            metadata,
            attempts,
            recovered,
        };
    }

    async function selectResult(artifact, method, metadata, recovered, index) {
        if (artifact.items) return await commitResult(artifact, method, metadata, recovered);

        if (silentFallback) {
            if (artifact.mediaKind !== "video" || !artifact.mediaInfo?.hasAudio) return null;
        } else if (
            ["auto", "video"].includes(outputType) &&
            artifact.mediaKind === "video" &&
            artifact.mediaInfo?.hasAudio === false &&
            plan.indexOf("yt-dlp", index + 1) !== -1 &&
            engineRegistry.has("yt-dlp")
        ) {
            silentFallback = { artifact, method, metadata, recovered };
            log.info(`Trying yt-dlp for an audio-bearing version of the ${method} video.`);

            return null;
        }

        return await commitResult(artifact, method, metadata, recovered);
    }

    for (const [index, engineName] of plan.entries()) {
        options.signal?.throwIfAborted();

        if (silentFallback && engineName !== "yt-dlp") continue;

        const engine = engineRegistry.get(engineName);

        if (!engine) continue;

        const attemptDir = path.join(jobDir, `attempt-${String(index + 1).padStart(2, "0")}-${engineName}`);
        await fs.mkdir(attemptDir, { recursive: true });
        const startedAt = performance.now();
        let collectionAttempt = false;
        await options.onStatus?.({
            phase: "resolving",
            engine: engineName,
            attempt: index + 1,
            totalAttempts: plan.length,
        });

        try {
            options.signal?.throwIfAborted();
            const candidate = await engine(rawUrl, attemptDir, {
                ...options,
                maxBytes,
                outputType,
                onCollection: (count) => {
                    expectedItems = Math.max(expectedItems, count);
                    collectionAttempt = count > 1;
                },
                onProgress: (progress) => options.onStatus?.({ phase: "downloading", engine: engineName, progress }),
            });
            collectionAttempt ||= Boolean(candidate.items);
            const validated = candidate.items
                ? await validateMediaCollection(candidate.items, { outputType, maxBytes, signal: options.signal })
                : await validateArtifact(candidate, { outputType, maxBytes, preferredName: candidate.fileName, signal: options.signal });

            if ((validated.items?.length ?? 1) < expectedItems) {
                throw collectionFailure(new Error("The engine returned only part of the Instagram post."));
            }

            const result = await selectResult(
                { ...candidate, ...validated },
                candidate.method || engineName,
                candidate.metadata ?? null,
                Boolean(candidate.recoveredFromProcessError),
                index,
            );

            if (result) return result;
        } catch (error) {
            options.signal?.throwIfAborted();

            if (error instanceof UserFacingError && error.stopFallback) {
                if (["PRIVATE_URL", "INVALID_URL", "TEMP_LIMIT"].includes(error.code)) throw error;

                if (!silentFallback) throw error;

                attempts.push({
                    engine: engineName,
                    error: compactEngineError(error.message),
                    elapsedMs: performance.now() - startedAt,
                });
                continue;
            }

            const recovered =
                collectionAttempt || expectedItems > 1 || error.incompleteCollection
                    ? null
                    : await recoverArtifact(attemptDir, { outputType, maxBytes, signal: options.signal });

            if (recovered) {
                const result = await selectResult(recovered, engineName, null, true, index);

                if (result) {
                    log.warn(`${engineName} failed after producing a valid artifact; committing the artifact and stopping fallback.`);

                    return result;
                }

                continue;
            }

            const detail = compactEngineError(error instanceof DownloadMethodError ? error.publicMessage : error.message);
            attempts.push({ engine: engineName, error: detail, elapsedMs: performance.now() - startedAt });
            log.warn(`${engineName} failed: ${detail}`);
            await fs.rm(attemptDir, { recursive: true, force: true });
        }
    }

    options.signal?.throwIfAborted();

    if (silentFallback) {
        log.info("No audio-bearing alternative was found; keeping the original silent video.");

        return await commitResult(silentFallback.artifact, silentFallback.method, silentFallback.metadata, silentFallback.recovered);
    }

    const unsupported = attempts.length > 0 && attempts.every((attempt) => /unsupported url|no suitable extractor/i.test(attempt.error));
    const error = userError(publicFailure(rawUrl, attempts, outputType), unsupported ? "UNSUPPORTED_MEDIA" : "DOWNLOAD_FAILED", {
        stopFallback: unsupported,
    });
    error.attempts = attempts;

    throw error;
}

export { DEFAULT_ENGINES };
