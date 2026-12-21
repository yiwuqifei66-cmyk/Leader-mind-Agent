export function features() {
  return {
    rewrite: process.env.JIAOWU_P3_REWRITE !== '0',
    evaluation: process.env.JIAOWU_P3_EVAL !== '0',
    tasks: process.env.JIAOWU_P2_DIALOGUE !== '0',
    claims: process.env.JIAOWU_P2_OUTPUT !== '0',
    shadow: process.env.JIAOWU_P2_SHADOW !== '0',
    diagnostics: process.env.JIAOWU_P2_DIAGNOSTICS !== '0',
    dialogue: process.env.JIAOWU_P1_DIALOGUE !== '0',
    query: process.env.JIAOWU_P1_QUERY !== '0',
    output: process.env.JIAOWU_P1_OUTPUT !== '0',
    retrieval: process.env.JIAOWU_P1_RETRIEVAL !== '0',
  }
}
