import assert from "node:assert/strict";
import dns from "node:dns";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { before, mock } from "node:test";
import { downloadMedia } from "../../src/media-core/download/orchestrator.js";
import { DownloadMethodError } from "../../src/media-core/utils/errors.js";
import { checkFFmpeg, runFFmpeg } from "../../src/media-core/utils/ffmpeg.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

before(() => {
    mock.method(dns.promises, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
});

async function tempJob() {
    return await fs.mkdtemp(path.join(os.tmpdir(), "mediafilez-test-"));
}

test("does not return a page preview when the requested Instagram story is missing", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const avatar = path.join(jobDir, "avatar.png");
    await fs.writeFile(avatar, PNG);
    const engines = new Map([
        [
            "gallery-dl",
            async () => {
                throw new DownloadMethodError("gallery-dl", "NotFoundError: Requested story could not be found");
            },
        ],
        ["page-metadata", fileEngine(avatar, "page-metadata", [])],
    ]);

    await assert.rejects(
        downloadMedia("https://www.instagram.com/stories/example/1234567890/", jobDir, { outputType: "auto", engines }),
        /Instagram did not return the requested story/,
    );
});

test("returns story media from the Instagram story extractor", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const story = path.join(jobDir, "story.png");
    await fs.writeFile(story, PNG);
    const calls = [];
    const engines = new Map([
        ["gallery-dl", fileEngine(story, "gallery-dl", calls)],
        ["page-metadata", fileEngine(story, "page-metadata", calls)],
    ]);

    const result = await downloadMedia("https://www.instagram.com/stories/example/1234567890/", jobDir, {
        outputType: "auto",
        engines,
    });

    assert.deepEqual(calls, ["gallery-dl"]);
    assert.equal(result.mediaKind, "image");
});

async function videoFixture(directory, name, withAudio) {
    const filePath = path.join(directory, name);
    const args = ["-f", "lavfi", "-i", "color=c=blue:s=64x64:r=10:d=0.5"];

    if (withAudio) args.push("-f", "lavfi", "-i", "sine=frequency=440:duration=0.5");

    args.push("-c:v", "libx264", "-pix_fmt", "yuv420p");

    if (withAudio) args.push("-c:a", "aac");

    args.push("-y", filePath);
    await runFFmpeg(args);

    return filePath;
}

function fileEngine(source, method, calls) {
    return async (_url, attemptDir) => {
        calls.push(method);
        const filePath = path.join(attemptDir, path.basename(source));
        await fs.copyFile(source, filePath);

        return { filePath, fileName: path.basename(filePath), method };
    };
}

for (const outputType of ["video", "auto"]) {
    test(`${outputType} prefers an audible video over a silent first result`, async (t) => {
        if (!(await checkFFmpeg())) return t.skip("FFmpeg is not installed.");

        const jobDir = await tempJob();
        t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
        const silent = await videoFixture(jobDir, "silent.mp4", false);
        const audible = await videoFixture(jobDir, "audible.mp4", true);
        const calls = [];

        const result = await downloadMedia("https://example.com/post", jobDir, {
            outputType,
            plan: ["gallery-dl", "yt-dlp"],
            engines: new Map([
                ["gallery-dl", fileEngine(silent, "gallery-dl", calls)],
                ["yt-dlp", fileEngine(audible, "yt-dlp", calls)],
            ]),
        });

        assert.deepEqual(calls, ["gallery-dl", "yt-dlp"]);
        assert.equal(result.mediaKind, "video");
        assert.equal(result.mediaInfo.hasAudio, true);
        assert.equal(result.method, "yt-dlp");
    });
}

test("keeps an audio-bearing first video without probing another engine", async (t) => {
    if (!(await checkFFmpeg())) return t.skip("FFmpeg is not installed.");

    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const audible = await videoFixture(jobDir, "audible.mp4", true);
    const calls = [];

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "video",
        plan: ["gallery-dl", "yt-dlp"],
        engines: new Map([
            ["gallery-dl", fileEngine(audible, "gallery-dl", calls)],
            [
                "yt-dlp",
                async () => {
                    throw new Error("must not run");
                },
            ],
        ]),
    });

    assert.deepEqual(calls, ["gallery-dl"]);
    assert.equal(result.mediaInfo.hasAudio, true);
    assert.equal(result.method, "gallery-dl");
});

test("keeps the first silent video when the audio probe fails", async (t) => {
    if (!(await checkFFmpeg())) return t.skip("FFmpeg is not installed.");

    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const silent = await videoFixture(jobDir, "silent.mp4", false);
    const calls = [];

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "video",
        plan: ["gallery-dl", "yt-dlp"],
        engines: new Map([
            ["gallery-dl", fileEngine(silent, "gallery-dl", calls)],
            [
                "yt-dlp",
                async () => {
                    calls.push("yt-dlp");

                    throw new DownloadMethodError("yt-dlp", "Unavailable");
                },
            ],
        ]),
    });

    assert.deepEqual(calls, ["gallery-dl", "yt-dlp"]);
    assert.equal(result.method, "gallery-dl");
    assert.equal(result.mediaInfo.hasAudio, false);
});

test("auto keeps a video when the audio probe returns an image", async (t) => {
    if (!(await checkFFmpeg())) return t.skip("FFmpeg is not installed.");

    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const silent = await videoFixture(jobDir, "silent.mp4", false);
    const image = path.join(jobDir, "image.png");
    await fs.writeFile(image, PNG);
    const calls = [];

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "auto",
        plan: ["gallery-dl", "yt-dlp"],
        engines: new Map([
            ["gallery-dl", fileEngine(silent, "gallery-dl", calls)],
            ["yt-dlp", fileEngine(image, "yt-dlp", calls)],
        ]),
    });

    assert.deepEqual(calls, ["gallery-dl", "yt-dlp"]);
    assert.equal(result.mediaKind, "video");
    assert.equal(result.method, "gallery-dl");
});

test("video output rejects a mislabeled image and tries the next engine", async (t) => {
    if (!(await checkFFmpeg())) return t.skip("FFmpeg is not installed.");

    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const image = path.join(jobDir, "misleading.mp4");
    await fs.writeFile(image, PNG);
    const video = await videoFixture(jobDir, "video.mp4", true);
    const calls = [];

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "video",
        plan: ["gallery-dl", "yt-dlp"],
        engines: new Map([
            ["gallery-dl", fileEngine(image, "gallery-dl", calls)],
            ["yt-dlp", fileEngine(video, "yt-dlp", calls)],
        ]),
    });

    assert.deepEqual(calls, ["gallery-dl", "yt-dlp"]);
    assert.equal(result.mediaKind, "video");
    assert.equal(result.method, "yt-dlp");
});

test("auto names a detected image with its actual extension", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const image = path.join(jobDir, "misleading.mp4");
    await fs.writeFile(image, PNG);

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "auto",
        plan: ["gallery-dl"],
        engines: new Map([["gallery-dl", fileEngine(image, "gallery-dl", [])]]),
    });

    assert.equal(result.mediaKind, "image");
    assert.equal(result.extension, "png");
    assert.equal(result.fileName, "misleading.png");
});

test("stops after the first valid engine result", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const calls = [];
    const engines = new Map([
        [
            "first",
            async (_url, attemptDir) => {
                calls.push("first");
                const filePath = path.join(attemptDir, "result.png");
                await fs.writeFile(filePath, PNG);

                return { filePath, fileName: "result.png", method: "first" };
            },
        ],
        [
            "second",
            async () => {
                calls.push("second");

                throw new Error("must not run");
            },
        ],
    ]);

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "image",
        plan: ["first", "second"],
        engines,
    });

    assert.deepEqual(calls, ["first"]);
    assert.equal(result.committed, true);
    assert.equal(result.method, "first");
});

test("auto accepts the first recognized media kind", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const engines = new Map([
        [
            "detector",
            async (_url, attemptDir) => {
                const filePath = path.join(attemptDir, "detected.png");
                await fs.writeFile(filePath, PNG);

                return { filePath, fileName: "detected.png", method: "detector" };
            },
        ],
        [
            "yt-dlp",
            async () => {
                throw new Error("must not run");
            },
        ],
    ]);

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "auto",
        plan: ["detector", "yt-dlp"],
        engines,
    });

    assert.equal(result.mediaKind, "image");
    assert.equal(result.method, "detector");
});

test("falls back from a blocked Reddit response to a proxy artifact", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const calls = [];
    const engines = new Map([
        [
            "reddit-embed",
            async () => {
                calls.push("reddit-embed");

                throw new DownloadMethodError("reddit-embed", "HTTP 403");
            },
        ],
        [
            "reddit-proxy",
            async (_url, attemptDir) => {
                calls.push("reddit-proxy");
                const filePath = path.join(attemptDir, "result.png");
                await fs.writeFile(filePath, PNG);

                return { filePath, fileName: "result.png", method: "reddit-proxy:working.example" };
            },
        ],
    ]);

    const result = await downloadMedia("https://www.reddit.com/r/example/s/share", jobDir, {
        outputType: "auto",
        plan: ["reddit-embed", "reddit-proxy"],
        engines,
    });

    assert.deepEqual(calls, ["reddit-embed", "reddit-proxy"]);
    assert.equal(result.mediaKind, "image");
    assert.equal(result.method, "reddit-proxy:working.example");
});

test("recovers a complete artifact after an engine error and stops fallback", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const calls = [];
    const engines = new Map([
        [
            "unstable",
            async (_url, attemptDir) => {
                calls.push("unstable");
                await fs.writeFile(path.join(attemptDir, "complete.png"), PNG);

                throw new Error("process returned a non-zero exit code");
            },
        ],
        [
            "fallback",
            async () => {
                calls.push("fallback");

                throw new Error("must not run");
            },
        ],
    ]);

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "image",
        plan: ["unstable", "fallback"],
        engines,
    });

    assert.deepEqual(calls, ["unstable"]);
    assert.equal(result.recovered, true);
    assert.equal(result.method, "unstable");
});

test("does not start an engine after job cancellation", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const controller = new AbortController();
    controller.abort();
    let called = false;

    await assert.rejects(
        downloadMedia("https://example.com/post", jobDir, {
            outputType: "image",
            signal: controller.signal,
            plan: ["engine"],
            engines: new Map([
                [
                    "engine",
                    async () => {
                        called = true;
                    },
                ],
            ]),
        }),
        { name: "AbortError" },
    );
    assert.equal(called, false);
});

test("preserves cancellation reason and never starts an engine after resolving progress cancels", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const controller = new AbortController();
    const reason = new DOMException("explicit user cancellation", "AbortError");
    let called = false;
    await assert.rejects(
        downloadMedia("https://example.com/post", jobDir, {
            signal: controller.signal,
            outputType: "image",
            plan: ["engine"],
            engines: new Map([
                [
                    "engine",
                    async () => {
                        called = true;
                    },
                ],
            ]),
            onStatus() {
                controller.abort(reason);
            },
        }),
        (error) => error === reason,
    );
    assert.equal(called, false);
});

test("rejects forged image content before fallback and cleans its attempt files", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const source = path.join(jobDir, "valid.png");
    await fs.writeFile(source, PNG);
    const calls = [];
    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "auto",
        plan: ["forged", "fallback"],
        engines: new Map([
            [
                "forged",
                async (_url, directory) => {
                    calls.push("forged");
                    const filePath = path.join(directory, "forged.jpg");
                    await fs.writeFile(filePath, "<html>not media</html>");

                    return { filePath, fileName: "forged.jpg" };
                },
            ],
            ["fallback", fileEngine(source, "fallback", calls)],
        ]),
    });
    assert.deepEqual(calls, ["forged", "fallback"]);
    assert.equal(result.method, "fallback");
    await assert.rejects(fs.access(path.join(jobDir, "attempt-01-forged")), { code: "ENOENT" });
});

test("falls back when one engine reaches its own timeout", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const calls = [];
    const engines = new Map([
        [
            "timed-out",
            async () => {
                calls.push("timed-out");

                throw Object.assign(new Error("engine request timed out"), { name: "AbortError" });
            },
        ],
        [
            "fallback",
            async (_url, attemptDir) => {
                calls.push("fallback");
                const filePath = path.join(attemptDir, "result.png");
                await fs.writeFile(filePath, PNG);

                return { filePath, fileName: "result.png", method: "fallback" };
            },
        ],
    ]);

    const result = await downloadMedia("https://example.com/post", jobDir, {
        outputType: "image",
        plan: ["timed-out", "fallback"],
        engines,
    });

    assert.deepEqual(calls, ["timed-out", "fallback"]);
    assert.equal(result.method, "fallback");
});

test("does not misreport a generic HTTP 403 as missing account cookies", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const engines = new Map([
        [
            "blocked",
            async () => {
                throw new Error("HTTP Error 403: Forbidden");
            },
        ],
        [
            "unsupported",
            async () => {
                throw new Error("Unsupported URL");
            },
        ],
    ]);

    await assert.rejects(
        downloadMedia("https://example.com/stock-page", jobDir, {
            outputType: "image",
            plan: ["blocked", "unsupported"],
            engines,
        }),
        (error) => /blocked automated access/.test(error.message) && !/cookies/i.test(error.message),
    );
});

test("reports an upstream IP block without blaming missing cookies", async (t) => {
    const jobDir = await fs.mkdtemp(path.join(os.tmpdir(), "mediaworker-ip-block-"));
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    await assert.rejects(
        downloadMedia("https://www.tiktok.com/@fixture/video/1", jobDir, {
            plan: ["blocked"],
            engines: new Map([
                [
                    "blocked",
                    async () => {
                        throw new DownloadMethodError("blocked", "Your IP address is blocked from accessing this post");
                    },
                ],
            ]),
        }),
        (error) => /blocked automated access from the worker's network address/.test(error.message) && !/cookies/i.test(error.message),
    );
});

test("reports TikTok's regional restriction when no engine can retrieve the post", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const url = "https://vt.tiktok.com/fixture/";
    const restriction = {
        "yt-dlp": "ERROR: [TikTok] 123: Video not available, status code 10231",
        "gallery-dl": "[tiktok][error] Region locked - Try downloading with a VPN/proxy connection",
    };

    for (const [engine, detail] of Object.entries(restriction)) {
        await t.test(engine, async () => {
            const engines = new Map([
                [
                    engine,
                    async () => {
                        throw new DownloadMethodError(engine, detail);
                    },
                ],
                [
                    "page-metadata",
                    async () => {
                        throw new DownloadMethodError("page-metadata", "The page exposed no downloadable media metadata.");
                    },
                ],
            ]);

            await assert.rejects(downloadMedia(url, jobDir, { plan: [...engines.keys()], engines }), {
                code: "DOWNLOAD_FAILED",
                message: "TikTok restricts access to this post from the worker's region.",
            });
        });
    }
});

test("keeps trying TikTok fallback engines after a regional restriction", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const image = path.join(jobDir, "fixture.png");
    await fs.writeFile(image, PNG);
    const calls = [];
    const engines = new Map([
        [
            "yt-dlp",
            async () => {
                calls.push("yt-dlp");
                throw new DownloadMethodError("yt-dlp", "ERROR: [TikTok] 123: Video not available, status code 10231");
            },
        ],
        ["page-metadata", fileEngine(image, "page-metadata", calls)],
    ]);

    const result = await downloadMedia("https://vt.tiktok.com/fixture/", jobDir, {
        outputType: "auto",
        plan: [...engines.keys()],
        engines,
    });

    assert.deepEqual(calls, ["yt-dlp", "page-metadata"]);
    assert.equal(result.method, "page-metadata");
});

test("does not report an Instagram session requirement for another platform's empty response", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));

    await assert.rejects(
        downloadMedia("https://x.com/example/status/1", jobDir, {
            outputType: "video",
            plan: ["cobalt"],
            engines: new Map([
                [
                    "cobalt",
                    async () => {
                        throw new DownloadMethodError("cobalt", "error.api.fetch.empty");
                    },
                ],
            ]),
        }),
        (error) => /No playable video/.test(error.message) && !/authenticated session|cookies/i.test(error.message),
    );
});

test("does not expose Instagram authentication setup to users", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));

    await assert.rejects(
        downloadMedia("https://www.instagram.com/reel/example/", jobDir, {
            outputType: "video",
            plan: ["yt-dlp"],
            engines: new Map([
                [
                    "yt-dlp",
                    async () => {
                        throw new DownloadMethodError("yt-dlp", "Login required");
                    },
                ],
            ]),
        }),
        (error) => {
            assert.equal(error.message, "Could not retrieve media from this source. Try another link or try again later.");
            assert.doesNotMatch(error.message, /cookies|MEDIA_COOKIES_FILE|authenticated session/i);

            return true;
        },
    );
});

test("replaces verbose network block pages with a bounded engine error", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const blockPage = `[reddit][error] ${"body{color:red}".repeat(10_000)} You've been blocked by network security.`;

    await assert.rejects(
        downloadMedia("https://example.com/blocked", jobDir, {
            outputType: "video",
            plan: ["gallery-dl"],
            engines: new Map([
                [
                    "gallery-dl",
                    async () => {
                        throw new DownloadMethodError("gallery-dl", blockPage);
                    },
                ],
            ]),
        }),
        (error) => {
            assert.equal(error.attempts[0].error, "The source blocked this server's network address.");

            return true;
        },
    );
});

test("reports an image post before generic network failures", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const engines = new Map([
        [
            "blocked",
            async () => {
                throw new Error("HTTP Error 403: Forbidden");
            },
        ],
        [
            "reddit-embed",
            async () => {
                throw new DownloadMethodError("reddit-embed", "The Reddit post contains image media, not video.");
            },
        ],
    ]);

    await assert.rejects(
        downloadMedia("https://www.reddit.com/r/example/comments/abc/post", jobDir, {
            outputType: "video",
            plan: ["blocked", "reddit-embed"],
            engines,
        }),
        (error) => /source is an image.*choose image output/i.test(error.message),
    );
});

test("auto does not tell the user to switch to image output", async (t) => {
    const jobDir = await tempJob();
    t.after(() => fs.rm(jobDir, { recursive: true, force: true }));
    const engines = new Map([
        [
            "blocked",
            async () => {
                throw new Error("HTTP Error 403: Forbidden");
            },
        ],
        [
            "reddit-embed",
            async () => {
                throw new DownloadMethodError("reddit-embed", "The Reddit post contains image media, not video.");
            },
        ],
    ]);

    await assert.rejects(
        downloadMedia("https://www.reddit.com/r/example/comments/abc/post", jobDir, {
            outputType: "auto",
            plan: ["blocked", "reddit-embed"],
            engines,
        }),
        (error) => /blocked automated access/.test(error.message) && !/choose image output/i.test(error.message),
    );
});
