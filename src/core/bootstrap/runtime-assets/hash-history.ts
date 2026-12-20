import type { RuntimeAssetKind, RuntimeAssetsManifest } from "./types.ts";

// Previously released assets. Append hashes when a released bundled asset changes;
// this is the trust anchor for installs created before the manifest existed.
const RELEASED_BUNDLED_HASHES: Record<RuntimeAssetKind, Record<string, string[]>> = {
  workflow: {
    "blog-post": [
      "7598b5d41cd6b03ceef3208ab517e7d80332e33cb8d36d550619a435d28608ce",
      "68b55d2b52ca1e50179c691a329dfec66f6610607fe52904242efb404000b906",
      "1bd10d6b444eeeca2baf67c37237b8eb00131185e4c4b97b6dd4a60a491b29b5"
    ],
    bugfix: [
      "618a5cade4547ad22b03336ecfe3a7d4e38920f60a148aa0a5e30ce60e7302d4",
      "b7d0f2673bef98cfea1af3a0daf517c3c43dfddd140119a0a39124835c2d23f1",
      "0342f73b24551431802f9767c291c59cdfb983dc22ead0765b9580b1fa31f689"
    ],
    "code-feature": [
      "e96d9825166178f4c9fad73a719d39224e505d632d8cdca8450f47a4a64f3bdc",
      "c2474b73f6e6c27c329edf69c6c0d2c1cddd3755062329b42150162d15c8696a",
      "2089f6cf2e41e609899632338965df396e855be8552d26e43434e03c607d24d7"
    ],
    "customer-support": [
      "7bbc982d62a80c98e6ad46d6cfaef46509ab3767b4d7ddbc9fcfd8fd07743b0a",
      "e439ca342589418fdf41fd37b364b29258fbf33ece2809bfcbeb62ba72b60ccd",
      "5eaf0891bc3018f15d807bfcd4e6e926b54319beb89977fae4e5d7d24ee17852"
    ],
    "data-analysis": [
      "5654253787e1804ed5fa0adc3ab6f202a3eba046ae6b46f05962d491fdbfbe34",
      "fa1dffaf6864cc23ea3f793f179602af873ab7998128797bc58f37fd20cea917",
      "0b4ca719353bbc586a8e4dafdefe1b12dbdd71d4c0131b73022f9ae68a98d5fe"
    ],
    "docs-update": [
      "5bfb9c1414495000072e9d32f672351efe739f4175fada5714d0891f6d7b3a3e",
      "8c21e7a5952d61d73e5cb4b3e01725a25246686e0cb96c3397ffa8d56d20a8d2",
      "b2592ad5d0ea0f5381d3beb0233d93de7de51c797d47cc306572a8825b74dbae"
    ],
    "frontend-ui-change": [
      "1d0c836346558f5e37ec22401d5f88e697a1b1ccec1d82148b991dfd904aa86b",
      "f54059f8ff3b9e97faf6fe9504fbdac1c07f99c8f74192179b9ce5527bb306f9",
      "f818d05bde29c8cb9e4f425136251dfe1ca69737614945694be71c3c633a8b2a"
    ],
    "incident-response": [
      "e485b35e16e03fb9476e14ecbb6c7b05b9a3be10359e0bafac67b754688cd3d7",
      "17969aa65952ae6d450034f84fcdc396c42da2fbb284adb8d2c2d603c076588a",
      "9360585f7e59b0ef572c65fe61a884454e02a1946d0866489098683b05b17311"
    ],
    "infrastructure-change": [
      "dfaf5f6342b5743a76334dff6f5d5b19672bf39c2bf722c1f7bc27d0c17999cf",
      "1c99c1883866a1cfec544ecf646713a00afaa21bb2619a48295eae6010ae62bc",
      "4b238ead9e58aee80d466f7e517c1b1372e17b660662fa49372edc52834b69d9"
    ],
    "marketing-asset": [
      "067383b0ff6dc966492bea6bcdd5c42ceb4f6cc341042c81b7a04c039f7200e4",
      "28c1a7d74c66ad22ba4785bb5d73476d3899266797667e58b489c1edbde6097f"
    ],
    "product-spec": [
      "de9481774f021412444f98c777ffcc9e7cf309e01ea14a7a235d715f887dd5ad",
      "fa4803089d8c1bb83c36e2552502acca02077f494b0c786b1d734fff242addb6",
      "bfbc77d4d52d4c57c42d37cb146dd3f6c1ccc927fa0275e1ae696613d0794c5d"
    ],
    "seo-investigation": [
      "60a33d1b0d3e25b65ee9bb23b1016d32e99e1dd8732319a7d7ec8eac4aec77a1",
      "03beee3170191ca88898b263f98505fad5454d91145efdd3aa7826ac304da99e",
      "5e68f9d7ddcd5a7f93ee9a0fda144e57e4b854a69e69a79f15a9035edbf6205d"
    ],
    "technical-debt": [
      "2f0665b873f733f188da4c47205e4f2d9c1321718ebe9a717feca55de1612899",
      "02be6a8a53353f20080e35b3ac1a5ef4a6612633806cef3e21b683de6d1a92df",
      "133036476c2c2a252d3f4fb73593175887cc28e7824fa328266b697285a93037"
    ],
    "ux-research": [
      "bc17d5c24788950ebe3c73dd0a754883a51cf28db848b4ecbf68b95c1bf9bae4",
      "ac0ba5c1873c5ecd96effc415196a3486670901dc8339613fad1c2ec630005eb"
    ],
    "write-document": [
      "fbe61999d45a09814b389e0f9b38881c5140d8f95098f80f8a2a7c7ac3729c28",
      "4a1076533f0dde4eea7287019890b0d0d5bc89e362f0444325d4df70ee3cdba6",
      "bfb91eaef583c47d017515c2a86a58ef7fdde64d19c5cb2cc1218a5104d3b94b"
    ]
  },
  skill: {
    "harness-turn-loop": ["6057c838e26bdf8720de6b90355bb92bea223641468c3d08141e8ceecf77d5a5"]
  }
};

// The old migration hash trims whitespace. These hashes cover the exact installed bytes from v0.9.2 through v0.16.0.
const RELEASED_SKILL_CONTENT_HASHES: Record<string, string> = {
  "add-agent-cli": "feb4aa223d2f773dbb173157d135f674c8bbedb9d92e4293a32453bfc1612a95",
  "code-review": "a818bb661afecd942b71893c59fc57ff1b7fc2ae00f7ed924d2b4843a02b009a",
  "content-production": "d35bc5145b848ada044cecd746c9cb4705a9e506c2334357f6d7d2ee14d5d86e",
  "customer-support-triage": "98fad189663b201a774744dc7b82d64ea2b6faf4aba6425b274cdeabed0a65b4",
  "data-analysis": "0d1e6c159c835835e0271d431abaf5501f9304b71893773a0b97878994728a29",
  "debug-prior-runs": "df9eb2f57c478be602c59fde2f428bc823ce0d7371d9221938e976a35b4abe4d",
  "frontend-qa": "cc8d10e3ddddf27aec09f0b705e6efd8027dd90bbb6b3d096c04d60112bfcfb2",
  "harness-checks": "f12d48e9aec9ac7f0a24a3cf4981d5adb987a1d5cd61e770c58293eecd53bfba",
  "harness-memory": "facfe99704bdbd9e995cb3a19bec59f2c6f6a3b6b85efb36b4925981b29db15b",
  "harness-quality": "63367cdb7887051373382bac6a0be7535db4ac8ae4def3799f4733a1ac0231c6",
  "harness-skill-author": "748c95878f28bf2979f522a64b748787a1835087bca0306a0d5e646341e5431e",
  "harness-turn-loop": "df166a3f2d891628a6171f140eee262f793ef58cb83c3dfe3c33b5c2ddb74af6",
  "incident-response": "01c91c8be9aa471f1d317dd60a534a6bb7adaaa5a5777da45c49aef2712f2013",
  "infrastructure-change": "3b59b2a49876d4d57bd64bb4774b226e4198b7c74d2bb363fc0b69969bd272e6",
  "operator-handoff": "448c515341482af409c6880bfef43095a7df8756a9970fdf34c0b788873966f3",
  "pr-driven-execution": "895756b718f5207f17ac5416548ea39609f824efe39e1a0e591eb6f19f7d0534",
  "product-discovery": "40eeb1dbfe47d1119a44b0a4baa7ffe3b84ef251ea731be392a37f94ec69e42a",
  "proposal-first": "8acbc1d1c5871db3814d61d98086c7973ede297b42391b4040be19bd6d8f1972",
  "release-readiness": "f78de893a36b3da41131967304b10d8a7c1627aed3708b3c38f2e20b567e73c7",
  "seo-growth": "ded46448ec39a9c9580dbadf296552b0e5449bae79210a44b1997152d3ebeda8",
  "tech-debt-capture": "2b0db1259f239da082f2fd505c6015d4550300d1f604b914716cf1b7f93271a3",
  "technical-investigation": "3b3015ad0a2c3b699d62fa30a8ce556c19812ac704f993938b491e205498d031"
};

const RETIRED_SKILL_HASHES: Record<string, readonly string[]> = {
  "harness-turn-loop": ["6e2399645a866e8d84e88f5b575a47b8bd156b577147f1abc43e3e6eca2f0f68"],
  "proposal-first": ["388e8a26f8f3704a1dac810601f4fc820fbbc650400f6e65169656ecf5ae56fd"],
  "harness-memory": ["a7b4d7905fb1d47cf2874f47c2666c13a0404c9bbd784ca877c05474889d6537"],
  "code-review": [
    "fe469d71d95cff6cac3202fc6e1fa40a4085055d980ce242d10c0ae23fb0b05c",
    "1d46bcc0bca1c62df9abcb748f60825a02a9c3f2c099fc619c14154e74434936"
  ],
  "debug-prior-runs": [
    "4586d5be5391042d53d3b95292e2f2ccb53e4e6f607b1b0ac5e9cf8ed5ebd68a",
    "b2bb48b648df69da89105eeb3f5d1bd8b41ceafe43e750402762333d6763eafc"
  ],
  "harness-quality": [
    "f73fe16caf8ab28aadb9219626c5538247c56414809dc70bfb821e0546a819a1"
  ],
  "harness-skill-author": [
    "5460cd035715ded6845fe9dbbeb3ec810dab1771f982e8994ec4a0c29512f70c",
    "7911b7aa23054e183606026f41a3f729e18993af2c0428da604027b32e247f1b"
  ],
  "pr-driven-execution": [
    "3431b508bffc17b90697c7d97b55854624006e084c84a6532841c4fcc7dfa4f4",
    "26f041e8fa477cd245ec2fefe32ac2bf9fdd2facdea42462c49ffb10aa83e517"
  ],
  "technical-investigation": [
    "fe7a7a0068f5d6e69929ff20b288ebc45e9ec61d3b8f83634e55788085f0c262"
  ]
};

export function matchesReleasedSkillHash(id: string, hash: string): boolean {
  return RELEASED_SKILL_CONTENT_HASHES[id] === hash || RETIRED_SKILL_HASHES[id]?.includes(hash) === true;
}

function historyBucket(
  manifest: RuntimeAssetsManifest,
  kind: RuntimeAssetKind
): Record<string, string[]> {
  if (!manifest.hashHistory) {
    manifest.hashHistory = { workflows: {}, skills: {} };
  }
  return kind === "workflow" ? manifest.hashHistory.workflows : manifest.hashHistory.skills;
}

export function knownBundledHashes(
  manifest: RuntimeAssetsManifest,
  kind: RuntimeAssetKind,
  id: string
): string[] {
  const entry =
    kind === "workflow" ? manifest.workflows[id] : manifest.skills[id];
  const global = historyBucket(manifest, kind)[id] ?? [];
  const local = entry?.bundledHashHistory ?? [];
  const released = RELEASED_BUNDLED_HASHES[kind][id] ?? [];
  const hashes = new Set<string>([...released, ...global, ...local]);
  if (entry?.bundledHash) hashes.add(entry.bundledHash);
  if (entry?.priorBundledHash) hashes.add(entry.priorBundledHash);
  return [...hashes];
}

export function recordBundledHashHistory(
  manifest: RuntimeAssetsManifest,
  kind: RuntimeAssetKind,
  id: string,
  hash: string
): void {
  const bucket = historyBucket(manifest, kind);
  const next = new Set(bucket[id] ?? []);
  next.add(hash);
  bucket[id] = [...next].sort();
}
