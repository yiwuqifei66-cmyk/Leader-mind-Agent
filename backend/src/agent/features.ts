export function features() {
  return {
    dialogue: process.env.JIAOWU_P1_DIALOGUE !== '0',
    query: process.env.JIAOWU_P1_QUERY !== '0',
    output: process.env.JIAOWU_P1_OUTPUT !== '0',
    retrieval: process.env.JIAOWU_P1_RETRIEVAL !== '0',
  }
}
