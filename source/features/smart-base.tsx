import * as pageDetect from 'github-url-detection';

import features from '../feature-manager.js';
import api from '../github-helpers/api.js';
import {expectToken} from '../github-helpers/github-token.js';
import {getRepo} from '../github-helpers/index.js';
import {findRuleMatch, replaceRepoRulesFromObservations, type Observation} from '../helpers/smart-base-rules.js';
import SmartBaseBranches from './smart-base.gql';
import SmartBasePrHistory from './smart-base-history.gql';

type BranchData = {
	defaultBranch: string;
	branches: string[];
};

// Parse `/owner/repo/compare/<base>...<head>`. Branch names may contain `/`.
function parseCompareUrl(pathname: string): {base: string; head: string} | undefined {
	const match = /\/[^/]+\/[^/]+\/compare\/(.+)$/.exec(pathname);
	if (!match) return undefined;
	const raw = decodeURIComponent(match[1]!);
	const separatorIndex = raw.indexOf('...');
	if (separatorIndex === -1) return undefined;
	const base = raw.slice(0, separatorIndex);
	const head = raw.slice(separatorIndex + 3);
	if (!base || !head) return undefined;
	return {base, head};
}

async function fetchBranches(): Promise<BranchData> {
	const {repository} = await api.v4(SmartBaseBranches) as {
		repository: {
			defaultBranchRef: {name: string} | undefined;
			refs: {nodes: Array<{name: string}>};
		};
	};
	return {
		defaultBranch: repository.defaultBranchRef?.name ?? '',
		branches: repository.refs.nodes.map(n => n.name),
	};
}

async function suggestBase(
	repoNwo: string,
	source: string,
	available: readonly string[],
): Promise<string | undefined> {
	const rule = await findRuleMatch(repoNwo, source);
	if (rule && available.includes(rule.base)) {
		return rule.base;
	}

	return undefined;
}

async function autoSwitchBaseIfNeeded(signal: AbortSignal): Promise<void> {
	const repo = getRepo();
	if (!repo) return;

	const parsed = parseCompareUrl(location.pathname);
	if (!parsed) return;

	const {base: currentBase, head} = parsed;
	const sourceName = head.includes(':') ? head.split(':').pop()! : head;

	let data: BranchData;
	try {
		data = await fetchBranches();
	} catch (error) {
		console.warn('[rgh smart-base] fetchBranches failed', error);
		return;
	}

	if (signal.aborted) return;

	// One memory key: the last head we evaluated for this repo. If the head
	// hasn't changed since we last looked, leave the base alone — whatever
	// it is now reflects either our previous decision or the user's manual
	// adjustment, both of which we want to respect. A new head means a new
	// decision and we re-evaluate.
	const lastHeadKey = `smart-base:last-head:${repo.nameWithOwner}`;
	const lastHead = sessionStorage.getItem(lastHeadKey);
	if (lastHead === head) return;

	const suggestion = await suggestBase(repo.nameWithOwner, sourceName, data.branches);
	sessionStorage.setItem(lastHeadKey, head);
	if (!suggestion || suggestion === currentBase) return;

	const newPath = location.pathname.replace(
		/(\/compare\/).+$/,
		`$1${encodeURIComponent(suggestion)}...${encodeURIComponent(head)}`,
	);
	location.assign(newPath + location.search + location.hash);
}

// ---- Backfill: seed rules from existing PRs once per (repo, session) ----

type PrHistoryResponse = {
	repository: {
		pullRequests: {
			nodes: Array<{number: number; baseRefName: string; headRefName: string; updatedAt: string}>;
		};
	};
};

async function backfillFromPrHistory(repoNwo: string): Promise<void> {
	console.log('[rgh smart-base] backfill: starting for', repoNwo);
	let response: PrHistoryResponse;
	try {
		response = await api.v4(SmartBasePrHistory) as PrHistoryResponse;
	} catch (error) {
		console.warn('[rgh smart-base] backfill: API call failed', error);
		return;
	}

	const prs = response.repository?.pullRequests?.nodes ?? [];
	console.log(`[rgh smart-base] backfill: found ${prs.length} open+merged PRs`);

	const observations: Observation[] = [];
	for (const pr of prs) {
		if (!pr.headRefName || !pr.baseRefName) continue;
		const timestamp = Date.parse(pr.updatedAt);
		console.log(`[rgh smart-base] backfill: #${pr.number} ${pr.headRefName} -> ${pr.baseRefName} @ ${pr.updatedAt}`);
		observations.push({
			source: pr.headRefName,
			base: pr.baseRefName,
			timestamp: Number.isNaN(timestamp) ? Date.now() : timestamp,
		});
	}

	await replaceRepoRulesFromObservations(repoNwo, observations);
	console.log(`[rgh smart-base] backfill: done (${observations.length} observations, repo rules replaced)`);
}

function isPageReload(): boolean {
	const [entry] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
	return entry?.type === 'reload';
}

// Module-level: runs once per full document load (any github page).
// Skips on tab refreshes; runs on every other navigation type.
(() => {
	if (isPageReload()) {
		console.log('[rgh smart-base] backfill: skipping (tab refresh)');
		return;
	}

	const repo = getRepo();
	if (!repo) return;

	void (async () => {
		try {
			await expectToken();
		} catch (error) {
			console.warn('[rgh smart-base] backfill: no token, skipping', error);
			return;
		}

		await backfillFromPrHistory(repo.nameWithOwner);
	})();
})();

async function init(signal: AbortSignal): Promise<void> {
	try {
		await expectToken();
	} catch (error) {
		console.warn('[rgh smart-base] no token, skipping', error);
		return;
	}

	try {
		await autoSwitchBaseIfNeeded(signal);
	} catch (error) {
		console.warn('[rgh smart-base] auto-switch error', error);
	}
}

void features.add(import.meta.url, {
	include: [
		pageDetect.isCompare,
	],
	awaitDomReady: true,
	init,
});

/*

Test URLs:

https://github.com/refined-github/sandbox/compare/main...some-feature-branch

*/
