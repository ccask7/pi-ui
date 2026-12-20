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

/** 明确要求全局/个人记忆的正向表达（不含否定；否定在 decideScope 优先处理）。
 *  「全局生效」「跨项目共享」等孤立词组无授权效力，必须明确针对记忆保存/使用范围。 */
export function isExplicitPersonalScope(text) {
	const s = String(text ?? "");
	if (/(保存为|存为|设为|标记为|记为|作为|保存到)\s*(个人|全局)\s*(记忆|偏好|规则|范围)?/.test(s)) return true;
	if (/(^|[，。：:；;\s])(个人记忆|个人偏好|个人规则|全局记忆|全局规则|全局偏好)(?=$|[，。：:；;\s])/.test(s)) return true;
	if (/(所有项目(都|均|也)?(要|应|需|须|遵循|适用|通用|用|使用)|所有项目[^。；,，\n]{0,12}(都|均)?(回答|使用|遵循|适用|生效))/.test(s)) {
		return true;
	}
	if (/(以后|今后|无论|不管)[^。；,，\n]{0,10}所有项目|不管哪个项目|不限于当前项目/.test(s)) return true;
	return false;
}

/** 范围判断（优先级）：明确禁止跨项目 → 明确限定当前项目 → 明确全局保存 → 默认当前项目。 */
export function decideScope(text) {
	const s = String(text ?? "");
	const denyGlobal =
		/(不要|别|不用|禁止|勿|不能|不得|避免|不是|并非|并不)[^。；;，,\n]{0,12}(跨项目|全局|所有项目|个人记忆|个人范围|个人偏好)/.test(s) ||
		/(跨项目|个人记忆|全局)[^。；;，,\n]{0,8}(不要|别|禁止|不共享|不生效|仅限本项目|只限本项目|不是)/.test(s);
	const projectLocked =
		denyGlobal ||
		/(仅|只)(限|在|用于|保存到|保存为|用在)?\s*(本|当前)项目/.test(s) ||
		/只对本项目|不跨项目|不共享到其他项目|不要共享到其他项目/.test(s);
	if (projectLocked) return { scope: "project", denyGlobal, explicit: true, locked: true };
	if (isExplicitPersonalScope(s)) return { scope: "personal", denyGlobal: false, explicit: true, locked: false };
	return { scope: "project", denyGlobal: false, explicit: false, locked: false };
}

export function createPolicy({ now = () => Date.now() } = {}) {
	/** 时间/范围/临时性判断（保存请求与长期授权分离）。 */
	function parseTemporal(text) {
		const s = String(text ?? "");
		const t = now();
		let validUntil = 0;
		let taskScoped = false;
		let trial = false;
		const scopeInfo = decideScope(s);
		const personalAsked = scopeInfo.scope === "personal";
		// 仅本轮：只存在于运行内存，不写 JSONL/交接/历史版本
		const roundOnly = /(本轮|这一轮|这轮|本轮内|仅本轮|本次对话|当前这一轮|这次(?!.*(?:任务|项目))|本次(?!任务))/.test(s);
		if (/这个任务|当前任务|本次任务|阶段性|阶段内|这个项目先/.test(s)) taskScoped = true;
		if (/先试试|试试看|先试一下|先试试看|试验一下|试一下看看|实验一下|看看效果|看一下效果|先这样用|先试着/.test(s)) trial = true;
		// 只是测试/假设/猜测：保存但不生效（待确认）
		const tentative =
			/(只是|仅仅|单纯|不过是)(?:一个)?(?:测试|试验|实验|假设|猜测|想法|草稿)|(?:测试|试验|实验)(?:方案|性质|阶段)|假设方案|不确定的方案|可能只是|后续?(?:可能)?(?:会)?(?:改|调整|变化)|后面再定|回头再定|以后再定|以后再说|待定/.test(
				s,
			);
		// 暂时/先按这个：阶段性要求（当前任务范围，不变成跨任务长期规范）
		const temporary =
			/(暂时|暂定|阶段性|阶段内|先按这个(?:来)?|先这样(?:用|执行)?|先这么(?:用|办|做)?|临时(?!目录|文件|表|端口|变量|路径|文件夹|配置|环境|服务|数据|缓存|值))/.test(
				s,
			);
		// 只有明确表达「这条记忆有效 N 天 / 接下来 N 天先这样」才解析为截止日期；
		// 「日志保留 30 天 / 备份保留 7 天」属于事实内容，不是记忆有效期。
		const days =
			/(?:这条(?:记忆)?|该条(?:记忆)?|此记忆|这条规则|该规则|本约定|(?:记忆|规则|约定)[^。；;，,\n]{0,8}?有效(?:期)?(?:为|是|:)?)\s*[^。；;，,\n]{0,16}?(\d+)\s*天|(?:接下来|未来|这)\s*(\d+)\s*天(?:内|之内)?\s*(?:先|暂时|只|按)|(?:先|暂时)(?:按|用|执行)[^。；;，,\n]{0,8}?(\d+)\s*天/.exec(
				s,
			);
		if (days) {
			const n = Number(days[1] ?? days[2] ?? days[3] ?? 0);
			if (n > 0) validUntil = t + Math.max(1, n) * DAY_MS;
		}
		if (/这周|本周|这个星期/.test(s)) validUntil = validUntil || endOfWeek(t);
		if (/今天|今日|今天先/.test(s)) validUntil = validUntil || endOfDay(t);
		if (/这周调试|本周调试/.test(s)) validUntil = validUntil || endOfWeek(t);
		if ((temporary || tentative) && !roundOnly) taskScoped = true;
		return {
			validUntil,
			roundOnly,
			taskScoped,
			trial,
			temporary,
			tentative,
			personalAsked,
			scope: scopeInfo.scope,
			denyGlobal: scopeInfo.denyGlobal,
			scopeLocked: scopeInfo.locked,
			explicitDeadline: validUntil > 0,
		};
	}

	/** 统一记忆决策：操作 / 范围 / 性质 / 有效期 / 确认状态（关键维度不确定时不形成正式长期记忆）。 */
	function decideMemory(text) {
		const raw = String(text ?? "");
		const analysis = analyzeUtterance(raw);
		const temporal = parseTemporal(raw);
		const clause = (() => {
			if (analysis.kind === "correction") return clauseForCorrection(raw);
			if (analysis.kind === "disable-intent") return disableClause(raw);
			if (analysis.kind === "remember") return rememberClause(raw);
			return raw;
		})();
		let nature = C.classifyNature(clause || raw);
		if (temporal.tentative && nature !== "env_fact") nature = "tentative";
		else if (temporal.trial && nature !== "env_fact") nature = "experiment";
		else if (temporal.temporary && !["env_fact", "glossary", "preference"].includes(nature)) nature = "tentative";
		const operation =
			analysis.kind === "remember"
				? "save"
				: analysis.kind === "correction"
					? "correct"
					: analysis.kind === "disable-intent"
						? "disable"
						: analysis.kind === "delete-intent"
							? "delete"
							: analysis.kind === "restore-intent"
								? "restore"
								: analysis.kind === "verify-intent"
									? "verify"
									: analysis.kind === "trace-intent"
										? "trace"
										: analysis.kind === "negated-remember"
											? "exclude"
											: ["quoted-example", "question", "meta-discussion"].includes(analysis.kind)
												? "none"
												: analysis.kind === "reevaluate"
													? "reevaluate"
													: "none";
		const confirmation = temporal.tentative ? "pending" : "confirmed";
		let validity;
		if (temporal.roundOnly) validity = "run";
		else if (temporal.tentative) validity = "task";
		else if (temporal.temporary || nature === "experiment") validity = "task";
		else if (temporal.validUntil) validity = "deadline";
		else validity = "durable";
		const disposition = temporal.roundOnly
			? "round-temporary"
			: analysis.kind === "negated-remember"
				? "exclude"
				: ["quoted-example", "question", "meta-discussion"].includes(analysis.kind)
					? "ignore"
					: nature === "experiment" || nature === "tentative"
						? "task-record"
						: "formal";
		return {
			operation,
			intent: analysis.kind,
			scope: temporal.scope,
			denyGlobal: temporal.denyGlobal,
			nature,
			validity,
			lifetime: validity,
			confirmation,
			requiresConfirmation: temporal.tentative || temporal.temporary,
			disposition,
			excludeOld: analysis.kind === "reevaluate",
			roundOnly: temporal.roundOnly,
			taskScoped: temporal.taskScoped,
			validUntil: temporal.validUntil,
			reviewDays: C.REVIEW_DAYS_BY_NATURE[nature] ?? 30,
			temporal,
		};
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
		// 历史追溯与重新评估优先于普通疑问句，避免「当时为什么选择…」「有更好的方法吗」被误判为普通提问
		if (/(当时为什么|当时怎么|上次为什么|之前为什么|原来的理由|原先的理由|为什么采用|为什么选|历史版本|旧版本|回顾.*理由)/.test(raw)) {
			return { kind: "trace-intent" };
		}
		if (
			/(重新选型|重新选方案|重新评估|重新考虑|重新设计|重新想|重新选|不考虑之前|抛开之前|不要参考之前|不参考之前|更好的方法|有没有更好|有什么更好|其他实现方式|别的实现方式|换个方案|换一种方案|换种做法|其他方案)/.test(
				raw,
			)
		) {
			return { kind: "reevaluate" };
		}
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

		// 3) 明确的确认/删除/恢复/停用/更正优先于新增记忆
		if (
			/(确认|核实)(这条|那条|该条|这个)(记忆|决定|记录|条目)?(仍然|继续|还)?(有效|适用)?/.test(raw) ||
			/这条(记忆|决定|记录|条目)?(仍然|继续|还)(有效|适用)/.test(raw) ||
			/(重新核实|标记为有效)/.test(raw)
		) {
			return { kind: "verify-intent" };
		}
		if (
			!/(不要|别|禁止|不用)\s*(删除|删掉|移除)/.test(raw) &&
			/(删除|删掉|移除|彻底删除)(这条|那条|这个|该条|关于.{1,20}的)?(记忆|记录|条目)?/.test(raw) &&
			!/(不考虑之前|抛开之前)/.test(raw)
		) {
			return { kind: "delete-intent" };
		}
		if (/(恢复)(这条|那条|该条|被删|归档)(的)?(记忆|记录|条目)/.test(raw)) return { kind: "restore-intent" };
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

	return { parseTemporal, decideMemory, analyzeUtterance, rememberClause, clauseForCorrection, disableClause, exclusionSegments };
}
