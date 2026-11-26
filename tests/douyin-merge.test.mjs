import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { COMMON_USER_AGENT, DIVIDING_LINE, douyinTypeMap, transMap } from "../constants/constant.js";
import { DY_TOUTIAO_INFO } from "../constants/tools.js";

// 加载真实类方法，跳过依赖机器人、Redis 和其他平台的模块初始化。
const source = fs.readFileSync(new URL("../apps/tools.js", import.meta.url), "utf8");
const classSource = source.slice(source.indexOf("export class tools extends plugin"));

function createTool(overrides = {}) {
    const context = vm.createContext({
        plugin: class {},
        transMap, douyinTypeMap, COMMON_USER_AGENT, DIVIDING_LINE, DY_TOUTIAO_INFO,
        URL, setTimeout,
        logger: { info() {}, warn() {}, error() {}, mark() {} },
        Bot: {},
        segment: { image: url => ({ image: url }), video: path => ({ video: path }) },
        replyWithRetry: (e, bot, message) => e.reply(message),
        mkdirIfNotExists: async () => {},
        checkAndRemoveFile: async () => {},
        ...overrides,
    });
    const Tools = vm.runInContext(`(${classSource.replace("export class", "class")})`, context);
    const tool = Object.create(Tools.prototype);
    Object.assign(tool, {
        identifyPrefix: "R", douyinCompression: false, douyinDisplayCover: true,
        douyinDuration: 60, videoDownloadConcurrency: 4, douyinVideoHostStats: new Map(),
        sendVideoToUpload: async () => {}, douyinComment: async () => {},
        resolveDouyinMusic: async () => {}, getCurDownloadPath: () => "/mock",
    });
    return tool;
}

function event() {
    const messages = [];
    return { sender: { card: "tester" }, user_id: "1", messages,
        reply: async msg => { messages.push(msg); return { message_id: "1" }; } };
}

test("Web/App 普通视频保留多源下载、日常标签和评论", async () => {
    const tool = createTool();
    const e = event();
    const attempted = [];
    const sent = [];
    const comments = [];
    const headers = { cookie: "test" };
    tool.downloadVideo = async (url, gif, downloadHeaders, concurrency, name) => {
        attempted.push({ url, downloadHeaders, concurrency, name });
        if (url.includes("bad.example")) throw new Error("TLS host mismatch");
        return "/mock/video.mp4";
    };
    tool.sendVideoToUpload = async (e, path) => sent.push(path);
    tool.douyinComment = async (...args) => comments.push(args);
    await tool.handleDouyinItem(e, {
        aweme_type: 0, is_story: true, desc: "简介", author: { nickname: "作者" },
        video: { play_addr_h264: { uri: "h264-id", url_list: [
            "https://good.example/video", "https://bad.example/video",
        ] }, duration: 1000, cover: { url_list: ["https://cover.example/image"] } },
    }, "https://www.douyin.com/video/123", "123", headers);
    assert.deepEqual(attempted.map(item => item.url), ["https://bad.example/video", "https://good.example/video"]);
    assert.ok(attempted.every(item => item.concurrency === 4 && /^douyin_123_\d+\.mp4$/.test(item.name)));
    assert.deepEqual(sent, ["/mock/video.mp4"]);
    assert.match(e.messages[0][1], /抖音日常/);
    assert.equal(comments[0][2], headers);
    assert.equal(tool.douyinVideoHostStats.get("good.example").success, 1);
});

test("未知类型和空图集支持仅含 H.264/H.265 的视频流", async () => {
    for (const aweme_type of [999, 68]) {
        for (const field of ["play_addr_h264", "play_addr_265"]) {
            const tool = createTool();
            let resolved;
            tool.handleDouyinResolvedVideo = async (e, options) => { resolved = options; };
            await tool.handleDouyinItem(event(), {
                aweme_type, images: [], video: { [field]: { url_list: ["https://cdn.example/video"] } },
            }, "https://www.douyin.com/video/123", "123", {});
            assert.equal(resolved.videoUrls[0], "https://cdn.example/video");
        }
    }
});

test("只有 URI 时仍生成压缩分辨率的后备下载地址", () => {
    const tool = createTool();
    tool.douyinCompression = true;
    const urls = tool.getDouyinVideoDownloadUrls({ play_addr_h264: { uri: "test-id" } }, undefined, "720p");
    assert.equal(urls.length, 1);
    assert.equal(urls[0], DY_TOUTIAO_INFO.replace("1080p", "720p").replace("{}", "test-id"));
});

test("SSR 单地址保持请求头透传，默认不请求评论", async () => {
    const tool = createTool();
    const headers = { Referer: "https://www.douyin.com/" };
    let downloaded;
    tool.downloadVideo = async (...args) => { downloaded = args; return "/mock/ssr.mp4"; };
    tool.douyinComment = async () => assert.fail("SSR 不应请求评论");
    await tool.handleDouyinResolvedVideo(event(), {
        videoUrl: "https://cdn.example/ssr", downloadHeaders: headers,
    });
    assert.equal(downloaded[0], "https://cdn.example/ssr");
    assert.equal(downloaded[2], headers);
});

test("封面发送失败时仍发送视频", async () => {
    const tool = createTool();
    const e = event();
    e.reply = async () => { throw new Error("cover failed"); };
    let sent = false;
    tool.downloadVideo = async () => "/mock/video.mp4";
    tool.sendVideoToUpload = async () => { sent = true; };
    await tool.handleDouyinResolvedVideo(e, {
        videoUrl: "https://cdn.example/video", coverUrl: "https://cdn.example/cover",
    });
    assert.equal(sent, true);
});

test("封面等待期间视频已经开始下载", async () => {
    const tool = createTool();
    const e = event();
    let releaseCover;
    e.reply = () => new Promise(resolve => { releaseCover = resolve; });
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    tool.downloadVideo = async () => { markStarted(); return "/mock/video.mp4"; };
    const sending = tool.handleDouyinResolvedVideo(e, { videoUrl: "https://cdn.example/video" });
    await started;
    assert.equal(typeof releaseCover, "function");
    releaseCover({ message_id: "1" });
    await sending;
});

test("达到时长限制时只发提示和评论，不下载视频", async () => {
    const tool = createTool();
    const e = event();
    let comments = 0;
    tool.downloadVideo = async () => assert.fail("超时长不应下载");
    tool.douyinComment = async () => { comments++; };
    await tool.handleDouyinResolvedVideo(e, {
        durationSeconds: 60, videoUrl: "https://cdn.example/video", enableComments: true, commentHeaders: {},
    });
    assert.match(e.messages[0], /最大时长/);
    assert.equal(comments, 1);
});

test("动图没有 URI 时使用直链并完成发送", async () => {
    const tool = createTool();
    const e = event();
    let downloaded;
    tool.downloadVideo = async url => { downloaded = url; return "/mock/animation.mp4"; };
    await tool.handleDouyinItem(e, {
        aweme_type: 68, images: [{ video: { play_addr_h264: {
            url_list: ["https://cdn.example/animation"],
        } } }],
    }, "https://www.douyin.com/note/123", "123", {});
    assert.equal(downloaded, "https://cdn.example/animation");
    assert.equal(e.messages[1][0].video, "/mock/animation.mp4");
});

test("文章短链抵达 article 页面立即结束，不额外请求页面", async () => {
    for (const destination of ["https://www.douyin.com/article/123", "https://m.douyin.com/share/article/123"]) {
        const requested = [];
        const tool = createTool({ axios: { get: async url => {
            requested.push(url);
            assert.equal(requested.length, 1);
            return { headers: { location: destination, "set-cookie": ["ttwid=token; Path=/"] } };
        } } });
        const result = await tool.douyinRequest("https://v.douyin.com/abc/");
        assert.equal(result.location, destination);
        assert.equal(result.ttwidValue, "token");
    }
});

test("原有视频、图集和直播短链终止判断保持有效", () => {
    const tool = createTool();
    for (const url of [
        "https://www.douyin.com/video/123", "https://www.douyin.com/note/123",
        "https://www.douyin.com/share/slides/123", "https://live.douyin.com/123",
        "https://webcast.amemv.com/douyin/webcast/reflow/123",
        "https://www.douyin.com/discover?modal_id=123",
    ]) assert.equal(tool.isResolvedDouyinUrl(url), true, url);
    assert.equal(tool.isResolvedDouyinUrl("https://v.douyin.com/abc/"), false);
});

test("长图文作品仍分发至上游新增处理流程", async () => {
    const tool = createTool();
    let articleId;
    tool.handleDouyinArticle = async (e, id) => { articleId = id; };
    await tool.handleDouyinItem(event(), { aweme_type: 163 }, "https://www.douyin.com/article/123", "123", {});
    assert.equal(articleId, "123");
});
