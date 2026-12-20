/**
 * memory · 策略纯逻辑（写入意图、时间范围、更正/停用解析、排除片段）。
 *
 * 从 index.mjs 抽离：权限/防误记判断集中在这里，避免不同写入入口各写一套规则。
 * 零 I/O、零宿主依赖，可独立单测。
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

/** 只有明确表达「个人记忆 / 全局记忆 / 所有项目遵循 / 跨项目生效」才算跨项目授权；
 *  「个人中心」「全局样式」「全局变量」是普通名词，不能当作范围授权。 */
export function isExplicitPersonalScope(text) {
	const s = String(text ?? "");
	if (/(保存为|存为|设为|标记为|记为|作为)\s*(个人|全局)\s*(记忆|偏好|规则)?/.test(s)) return true;
	if (/(^|[，。：:；;\s])(个人记忆|个人偏好|个人规则|全局记忆|全局规则|全局偏好)(?=$|[，。：:；;\s])/.test(s)) return true;
	if (
		/(所有项目(都|均|也)?(要|应|需|须|遵循|适用|通用|生效|使用)|所有项目(都|均)?(通用|这样|如此)|跨项目(生效|通用|适用|使用|共享|有效)|不管哪个项目|不限于当前项目|全局(生效|范围|通用|适用))/.test(
			s,
		)
	) {
		return true;
	}
	return false;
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
		personalAsked = isExplicitPersonalScope(s);
		if (/这个任务|当前任务|本次任务|这个项目先|先这样|就这样办|本轮先|这次|本轮|本次/.test(s)) taskScoped = true;
		if (/先试试|试试看|先试一下|先试试看|试验一下|试一下看看|实验一下|看看效果|看一下效果|先这样用|先试着/.test(s)) trial = true;
		const days = /(\d+)\s*天/.exec(s);
		if (days) validUntil = t + Math.max(1, Number(days[1])) * DAY_MS;
		if (/这周|本周|这个星期/.test(s)) validUntil = validUntil || endOfWeek(t);
		if (/今天|今日|今天先/.test(s)) validUntil = validUntil || endOfDay(t);
		if (/这周调试|本周调试/.test(s)) validUntil = validUntil || endOfWeek(t);
		return { validUntil, taskScoped, trial, personalAsked, explicitDeadline: validUntil > 0 };
	}

	/** 写入意图（优先级）：禁止记录 → 引用/讨论/疑问/探索 → 停用/更正 → 明确保存。 */
	function analyzeUtterance(text) {
		const raw = String(text ?? "").trim();
		if (!raw) return { kind: "none" };
		// 1) 禁止记录
		const negRemember =
			/(不要|别|不用|无需|不必|禁止|忘记|忘掉)\s*(记住|记下|记录|保存|记着|记下来|写入|存下来|这段|这条)/.test(raw) ||
			/(别记|不要记|不要保存|忘记这|忘掉这)/.test(raw);
		if (negRemember) return { kind: "negated-remember" };

		// 2) 引用、讨论、元讨论、疑问、探索：不能当作保存授权
		const quotedExample =
			/(例如|比如|假如|如果|假设|举例|打个比方)[^。！？\n]{0,40}(记住|记一下|记着|以后都)/.test(raw) ||
			/["'“「『][^"'”」』]{0,60}(记住|记一下|记着|以后都|不要再|别再)[^"'”」』]{0,60}["'“」』]/.test(raw);
		if (quotedExample) return { kind: "quoted-example" };
		const askVerb = /(看看|查看|检查|列出|显示|告诉|查询|搜索|确认|统计)/.test(raw);
		const memoryWord = /(记住|记忆|记下|记了|记着)/.test(raw);
		const metaDiscussion =
			/(担心|害怕|怕).{0,12}(被)?记住/.test(raw) ||
			/(会被|可能被|是否会被).{0,4}记住/.test(raw) ||
			/(只是|仅仅|暂时).{0,8}(猜测|想法|假设|举例)/.test(raw) && memoryWord ||
			/(讨论|聊聊|关于|检查|查找|搜索|测试).{0,18}(记住|记忆|记下|记了)/.test(raw) ||
			(askVerb && memoryWord && /(哪些|什么|哪个|哪里|多少|是否|有没有|吗|嘛|呢|[？?])/.test(raw));
		if (metaDiscussion) return { kind: "meta-discussion" };
		if (/(吗|嘛|么)[？?。.!！]?\s*$/.test(raw) && !/(请|帮我|记得)/.test(raw)) return { kind: "question" };
		if (
			!askVerb &&
			/[？?]/.test(raw) &&
			memoryWord &&
			!/(请|帮我|麻烦)?\s*(记住|记一下|记着|记下来|记录一下)/.test(raw)
		) {
			return { kind: "question" };
		}

		// 3) 明确的停用/遗忘/更正优先于新增记忆（避免「不要再参考旧端口」被存成新规则）
		if (
			/(这条不对|别再用这条|以后别再拿|不要再参考|以后不要参考|别再参考|以后不要拿|不要再拿|停用这条|忘掉这条|撤销这条|这条记忆不对)/.test(
				raw,
			)
		) {
			return { kind: "disable-intent" };
		}
		const correction =
			/(之前记错了?|记错了|记错[了啦]?|更正一下|更正[:：]|更正记忆|这条(记忆|记录)?(不对|错了)|你(之前)?记的.*(不对|错了)|记忆.*(不对|错了))/.test(
				raw,
			);
		if (correction) return { kind: "correction" };

		// 4) 明确保存请求：句首纯记忆请求，或明确否定规则（以后不要/别再…）
		const explicitRequest = /^(请|麻烦|帮我|请你|帮忙|麻烦你)?\s*(记住|记一下|记着|记下来|记录一下|记一条)/.test(raw);
		const negRule = /(以后不要|以后别|再也别|不要再|别再)/.test(raw);
		const devInstruction = /(把|将|这里|这个|按钮|背景|布局|样式).{0,12}(改为|改成|改用|换成)/.test(raw);
		if (explicitRequest || (negRule && !devInstruction && !memoryWord)) return { kind: "remember" };
		if (negRule && !devInstruction && /(自动提交|提交代码|默认|以后|禁止)/.test(raw)) {
			// 例如「以后不要自动提交代码」：没有「记住」字样但表达了长期约束
			return { kind: "remember" };
		}
		if (/(不考虑之前|抛开之前|不要参考之前|重新设计|重新想|重新评估|更好的方法|有什么更好)/.test(raw)) {
			return { kind: "reevaluate" };
		}
		return { kind: "none" };
	}

	/** 只移除纯记忆请求前缀，保留否定/时间/范围等实际语义。 */
	function rememberClause(task) {
		let t = String(task ?? "").trim();
		if (!t) return "";
		t = t.replace(/^(请|麻烦|帮我|请你|帮忙|麻烦你)?\s*(记住|记一下|记着|记下来|记录一下|记一条)[，,：:\s、]*/u, "");
		t = t.replace(/^[「『"'“](.*)[」』"'”]$/u, "$1");
		t = t.replace(/[。.!！\s]+$/u, "");
		return t;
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
		return body;
	}

	/** 从「不要再参考之前的端口 8788」里提取用于定位旧记忆的主题。 */
	function disableClause(task) {
		const raw = String(task ?? "").trim();
		if (!raw) return "";
		let body = raw.replace(
			/^(?:请|麻烦|帮我)?\s*(?:以后?不要|别再|再也别|不要)\s*(?:再)?\s*(?:参考|使用|拿|用)?\s*(?:之前|以前|旧的|原来的|那条|这条)?\s*(?:的)?\s*/u,
			"",
		);
		body = body.replace(/[，,]?\s*(?:做参考|作为参考|了|吧)[。.!！\s]*$/u, "").trim();
		body = body.replace(/[。.!！\s]+$/u, "");
		return body || raw;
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

	return { parseTemporal, analyzeUtterance, rememberClause, clauseForCorrection, disableClause, exclusionSegments };
}
