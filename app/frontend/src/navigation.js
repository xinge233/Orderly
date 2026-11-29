/**
 * 创建只保留最新请求的导航序列器。
 *
 * 每次导航同步递增版本并返回检查函数；异步加载完成后，旧导航只能得到 false，
 * 不得再替换主内容或重新触发视图动效。
 *
 * @returns {{begin: () => (() => boolean)}} 导航序列器
 */
export function createNavigationSequencer() {
    let revision = 0;
    return Object.freeze({
        begin() {
            const currentRevision = ++revision;
            return () => currentRevision === revision;
        }
    });
}