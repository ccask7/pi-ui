/**
 * memory · 策略纯逻辑（写入意图、时间范围、更正解析、排除片段）。
 *
 * 从 index.mjs 抽离：权限/防误记判断集中在这里，避免不同写入入口各写一套规则。
 * 零 I/O、零宿主依赖，可独立单测（plugins/memory/test/core.test.mjs 亦覆盖）。
 */
import * as C from "../client/core.mjs";

const DAY_MS = C.DAY_MS;

function dayStart(ms) {
	const d = new Date(ms);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

function endOfDay(ms) {
	return dayStart(ms) + DAY_MS - 1;
}

function endOfWeek(ms) {
	const d = new Date(dayStart(ms));
	const dow = d.getDay() === 0 ? 7 : d.getDay(); // 周一=1 ... 周日=7
	return d.getTime() + (7 - dow + 1) * DAY_MS - 1;
}

export function createPolicy({ now = () => Date.now() } = {}) {
	/** 时间范围与作用域提示。 */
	function parseTemporal(text) {
		const s = String(text ?? "");
		const t = now();
		let validUntil = 0;
		let taskScoped = false;
		let trial = false;
		let personalAsked = false;
		if (/个人|全局|所有项目|跨项目|不管哪个项目/.test(s)) personalAsked = true;
		if (/这个任务|当前任务|本次任务|这个项目先|先这样|就这样办|本轮先|这次|本轮|本次/.test(s)) taskScoped = true;
		if (/先试试|试试看|先试一下|先试试看|试验一下|试一下看看|实验一下|看看效果|看一下效果|先这样用|先试着/.test(s)) trial = true;
		const days = /(\d+)\s*天/.exec(s);
		if (days) validUntil = t + Math.max(1, Number(days[1])) * DAY_MS;
		if (/这周|本周|这个星期/.test(s)) validUntil = validUntil || endOfWeek(t);
		if (/今天|今日|今天先/.test(s)) validUntil = validUntil || endOfDay(t);
		if (/这周调试|本周调试/.test(s)) validUntil = validUntil || endOfWeek(t);
		return { validUntil, taskScoped, trial, personalAsked, explicitDeadline: validUntil > 0 };
	}

	/** 写入意图：引用/示例/反问/否定都不授权写入；普通开发指令不是记忆纠正。 */
	function analyzeUtterance(text) {
		const raw = String(text ?? "").trim();
		if (!raw) return { kind: "none" };
		const negRemember =
			/(不要|别|不用|无需|不必|禁止|忘记|忘掉)\s*(记住|记下|记录|保存|记着|记下来|写入|存下来|这段|这条)/.test(raw) ||
			/(别记|不要记|不要保存|忘记这|忘掉这)/.test(raw);
		if (negRemember) return { kind: "negated-remember" };
		const quotedExample =
			/(例如|比如|假如|如果|假设|举例|打个比方)[^。！？\n]{0,40}(记住|记一下|记着|以后都)/.test(raw) ||
			/["'“「『]\s*(记住|记一下|记着|以后都|不要再|别再)[^"'”」』]{0,80}["'“」』]/.test(raw);
		if (quotedExample) return { kind: "quoted-example" };
		if (/(吗|嘛|么)[？?。.!！]?\s*$/.test(raw) && !/(请|帮我|记得)/.test(raw)) return { kind: "question" };
		const pureRemember = /(记住|记一下|记着|记下来|记录一下)/.test(raw);
		const negRule = /(以后不要|以后别|再也别|不要再|别再)/.test(raw);
		const devInstruction = /(把|将|这里|这个|按钮|背景|布局|样式).{0,12}(改为|改成|改用|换成)/.test(raw);
		if (pureRemember || (negRule && !devInstruction)) return { kind: "remember" };
		// 只有明确指向「已有记忆/之前记错/更正」才算纠正；普通「改为/改用/应该是」是开发指令。
		const correction =
			/(之前记错了?|记错了|记错[了啦]?|更正一下|更正[:：]|更正记忆|这条(记忆|记录)?(不对|错了)|你(之前)?记的.*(不对|错了)|记忆.*(不对|错了))/.test(
				raw,
			);
		if (correction) return { kind: "correction" };
		if (/(这条不对|别再用这条|以后别再拿|不要再参考|以后不要拿|停用这条)/.test(raw)) return { kind: "disable-intent" };
		if (/(不考虑之前|抛开之前|不要参考之前|重新设计|重新想|重新评估|更好的方法|有什么更好)/.test(raw)) {
			return { kind: "reevaluate" };
		}
		return { kind: "none" };
	}

	/** 只移除纯记忆请求前缀，保留否定/时间/范围等实际语义。 */
	function rememberClause(task) {
		let t = String(task ?? "").trim();
		if (!t) return "";
		t = t.replace(/^(请|麻烦|帮我|请你|帮忙)?\s*(记住|记一下|记着|记下来|记录一下|记一条)[，,：:\s、]*/u, "");
		t = t.replace(/^[「『"'“](.*)[」』"'”]$/u, "$1");
		t = t.replace(/[。.!！\s]+$/u, "");
		return t.slice(0, 800);
	}

	/** 从明确更正语句里去掉更正标记，保留要更正的事实与限定条件。 */
	function clauseForCorrection(task) {
		const raw = String(task ?? "").trim();
		if (!raw) return "";
		let body = raw.replace(
			/^.*?(?:之前记错了?|记错了|记错[了啦]?|更正一下|更正记忆|更正[：:]?)[，,：:\s]*/u,
			"",
		);
		if (!body) body = raw.replace(/[，,]?\s*(更正一下|更正|记错了)[。.!！\s]*$/u, "").trim();
		body = body.replace(/[。.!！\s]+$/u, "");
		return body.slice(0, 800);
	}

	/** 把「不要记住这段：X」拆成若干可哈希匹配的片段（调用方只存哈希/长度）。 */
	function exclusionSegments(text) {
		const raw = String(text ?? "").trim();
		if (!raw) return [];
		const out = new Set();
		const add = (x) => {
			const t = String(x ?? "").trim();
			if ([...t].length >= 3) out.add(t);
		};
		add(raw);
		const stripped = raw.replace(
			/^(?:.*?)(不要|别|不用|无需|不必|禁止|忘记|忘掉)\s*(记住|记下|记录|保存|记下来|写入|存下来|记着)?\s*(这段|这条|这个|这些|一下)?[呀啊吧]?\s*[：:，,。；;\-—]?\s*/u,
			"",
		);
		add(stripped);
		for (const src of [raw, stripped]) {
			for (const seg of src.split(/[：:，,。.!！？?；;\n]+/)) {
				add(seg);
				const inner = seg.replace(
					/^(不要|别|不用|无需|不必|禁止|忘记|忘掉)\s*(记住|记下|记录|保存|记下来|写入|存下来|记着)?\s*(这段|这条|这个|这些|一下)?/u,
					"",
				);
				add(inner);
			}
		}
		return [...out];
	}

	return { parseTemporal, analyzeUtterance, rememberClause, clauseForCorrection, exclusionSegments };
}
