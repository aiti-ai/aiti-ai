/**
 * Built-in providers. Adding a platform = new folder + one line here.
 */
import type { ForgeProvider } from "../server/contract.ts";
import { yunxiaoProvider } from "./yunxiao/index.ts";
import { githubProvider } from "./github/index.ts";
import { giteeProvider } from "./gitee/index.ts";
import { gitlabProvider } from "./gitlab/index.ts";
import { codingProvider } from "./coding/index.ts";
import { atomgitProvider } from "./atomgit/index.ts";
import { cnbProvider } from "./cnb/index.ts";
import { giteaProvider } from "./gitea/index.ts";
import { bitbucketProvider } from "./bitbucket/index.ts";
import { jiraProvider } from "./jira/index.ts";
import { linearProvider } from "./linear/index.ts";
import { azureboardsProvider } from "./azureboards/index.ts";
import { tapdProvider } from "./tapd/index.ts";
import { youtrackProvider } from "./youtrack/index.ts";
import { feishuProjectProvider } from "./feishu-project/index.ts";
import { backlogMdProvider } from "./backlog-md/index.ts";

export const BUILTIN_PROVIDERS: ForgeProvider[] = [
  backlogMdProvider,
  yunxiaoProvider,
  githubProvider,
  giteeProvider,
  gitlabProvider,
  codingProvider,
  atomgitProvider,
  cnbProvider,
  giteaProvider,
  bitbucketProvider,
  jiraProvider,
  linearProvider,
  azureboardsProvider,
  tapdProvider,
  youtrackProvider,
  feishuProjectProvider,
];
