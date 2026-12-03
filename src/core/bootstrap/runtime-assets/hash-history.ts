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
