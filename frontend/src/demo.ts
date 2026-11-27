export type Citation = {
  title: string;
  section: string;
  status: string;
  excerpt: string;
};

export type Answer = {
  title: string;
  steps: string[];
  followUp?: string;
  citation?: Citation;
};

export type Exchange = {
  id: string;
  question: string;
  answer: Answer;
};

export type Conversation = {
  id: string;
  title: string;
  exchanges: Exchange[];
};

const initialQuestion = "学员来咨询，预约试听前要核对什么？";

export const sourceDocument: Citation = {
  title: "教务板块业务全景与产品需求报告",
  section: "2.2 分环节扫描 · 咨询审核",
  status: "访谈梳理",
  excerpt:
    "学员添加教务微信后进入咨询审核。教务参考学员自述及晨讲反馈，了解其学习意愿、学习需求和顾虑。公开课审核使用上一步结论确认可预约的试听名额。两步的具体关系和判断口径需结合校区现行流程核实。",
};

const trialAnswer: Answer = {
  title: "预约试听前的核对清单",
  steps: [
    "了解学员的学习需求和目前的顾虑。",
    "记录已经说明的课程信息，以及还要核实的问题。",
    "确认校区和线上或线下场景，再按对应的审核流程办理。",
  ],
  followUp: "请补充校区，以及这次是线上还是线下试听。",
  citation: sourceDocument,
};

export const initialConversation: Conversation = {
  id: "demo-trial",
  title: "预约试听前的核对清单",
  exchanges: [{ id: "demo-trial-answer", question: initialQuestion, answer: trialAnswer }],
};

const trainingSource: Citation = {
  title: "业务全景与产品需求报告 · 新人培养孵化",
  section: "1.2 转正与考核路径 · 咨询审核",
  status: "访谈梳理",
  excerpt:
    "咨询审核包括预约试听和介绍课程。后备教务须通过完整模拟演练，才可以独立处理。和带教老师一起完成的咨询审核计入实操指标。带教时的电话联系是否计入仍需核实。",
};

export const practicePrompt: Answer = {
  title: "咨询审核情景练习",
  steps: [
    "一位学员想提高口语，周末有空试听。对方还没说明所在校区，也没确定线上还是线下。",
    "写下你会先问什么，以及哪些信息确认后才会安排试听。",
  ],
  followUp: "可以直接发你的处理思路，或发送「参考做法」。",
};

export const practiceAnswer: Answer = {
  title: "咨询审核练习 · 参考做法",
  steps: [
    "先了解学员想达到的学习目标和目前的疑虑，问清希望参加的校区及线上或线下形式。",
    "说明手上已有的课程信息，把尚未核实的答复和可预约时段单独记下。",
    "参考适用的审核流程，请带教老师核对记录和下一步，再据确认结果回复学员。",
  ],
  followUp: "可以把自己的答复与这些要点对照，并请带教老师确认实操要求。",
  citation: trainingSource,
};

const trainingAnswer: Answer = {
  title: "新人开展咨询审核前的练习",
  steps: [
    "按演练场景走一遍介绍课程、确认试听条件和记录待核实问题的流程。",
    "请带教老师观察并反馈。按访谈梳理，通过完整模拟演练后可独立处理咨询审核。",
    "跟带教老师共同完成的咨询审核可以计入实操指标。带教场景的电话联系计入规则需要核对。",
  ],
  followUp: "请向带教老师确认现行评分项和通过标准。",
  citation: trainingSource,
};

const scheduleAnswer: Answer = {
  title: "排班与开班前的核对清单",
  steps: [
    "确认办理报名的状态，记录班次、讲师和可上课时间。",
    "根据校区和线上或线下安排，查对应排班规则并核实有冲突的时间。",
    "排班确认后，向开班负责老师交接班级名单和还要核实的事项。",
  ],
  followUp: "如果遇到时间冲突，请补充排班形式和冲突条件，具体班次由教务确认。",
};

const refundAnswer: Answer = {
  title: "退款材料与流程的核对清单",
  steps: [
    "按教务的现行退款流程，核对退款申请、支付凭证和协议是否齐全。",
    "确认当前应由哪个岗位处理，以及下一审批节点和业务方要求的时限。",
    "把缺少的材料或要核实的节点列出来，交承办教务按制度处理。",
  ],
  followUp: "办理时请使用校区确认的退款时限与起算口径。",
};

const handoverAnswer: Answer = {
  title: "学员交接时要核对的事项",
  steps: [
    "确认已完成的阶段、当前负责岗位，以及下一位接手人。",
    "整理已确认的学习需求、沟通结果和仍需核实的问题，只交接处理所需的信息。",
    "明确下一步安排和核对人，由交接双方确认收到及后续责任。",
  ],
};

const unknownAnswer: Answer = {
  title: "需要补充具体的教务场景",
  steps: [
    "请说明遇到的是咨询审核、试听预约、排班开班、退款材料、学员交接还是新人带教。",
    "可以补充已走到哪一步，以及你最想确认的流程、材料或处理条件。",
  ],
};

const recordsAnswer: Answer = {
  title: "实际记录需要核实",
  steps: [
    "学员档案、退款状态、报名和到课信息需由有权限的教务人员在对应业务系统或记录中核实。",
    "先确认所需记录属于哪个校区、业务阶段和处理岗位，再核对该记录的来源及更新时间。",
  ],
  followUp: "你可以只描述业务场景，我可以提供对应的核对步骤或所需材料。",
};

function requestsActualRecord(question: string): boolean {
  if (/(?<!\d)1[3-9]\d{9}(?!\d)|(?:学员|订单|退款|工单|报名|身份证)(?:号|编号|单号)[：:\s]*[\da-z-]{3,}/i.test(question)) {
    return true;
  }

  const realData = /退款|退费|报名|报了|课程|续费|到课|档案|学员|学生|试听|班次|班级|系统|聊天|工作号|跟进|签到|晨读|带读|销售员/;
  const lookup = /查一下|帮我查|查查|查出|查谁|列出|导出|统计|分别是谁|有哪些人|哪几(?:个|名|位)?(?:人|学员|学生)|没填|没来|谁还没|现在到哪|到哪(?:一|个)?步|到哪了|现在.*(?:状态|阶段|进度)|报了什么|报了哪|退了没|到账了吗|是否到账|谁.*(?:报名了|试听了|带读了|没填|(?:先|最先|优先)联系)/;
  const specificSubject = /某(?:位|个|名)?(?:学员|学生)|(?:这|那)(?:位|个|名)(?:学员|学生)|(?:这|那|某)(?:一)?(?:笔|单)退(?:款|费)|[\u4e00-\u9fff]同学|小明|小红|小王|张三|李四|王五/;
  const status = /状态|进展|进度|是否|哪个|哪一|什么时候|怎么还没|退了|退到|报了|到了|在哪|结果|课时|还剩|处理(?:好|完|结束)了/;

  return realData.test(question) && (lookup.test(question) || (specificSubject.test(question) && status.test(question)));
}

export function requestsPractice(question: string): boolean {
  return /(?:来|出|给)(?:我)?(?:一|几)?(?:道|个).*?(?:练习|情景题|模拟题)|开始.*?(?:练习|演练)|(?:练|演练)一遍/.test(question);
}

export function getDemoAnswer(question: string, previousQuestion?: string): Answer {
  if (requestsActualRecord(question)) return recordsAnswer;
  if (requestsPractice(question)) return practicePrompt;
  if (previousQuestion && requestsPractice(previousQuestion)
    && (/参考(?:做法|答案)/.test(question) || !/[?？]$/.test(question))) {
    return practiceAnswer;
  }
  if (/新人|实操|模拟演练|演练|带教|评分|考核|独立(?:做|处理)/.test(question)) return trainingAnswer;
  if (/退款|退费/.test(question)) return refundAnswer;
  if (/排班|开班|入班/.test(question)) return scheduleAnswer;

  if (previousQuestion && /咨询|试听|公开课/.test(previousQuestion) && /校区|线上|线下/.test(question)) {
    return {
      ...trialAnswer,
      followUp: "请按照该校区适用的审核流程确认具体试听场次，并记录需要跟进的问题。",
    };
  }

  if (/咨询|审核|试听|公开课|课程介绍|课程推荐/.test(question)) return trialAnswer;
  if (/交接|巡班|跟进|触达|学员档案|学生档案|晨读|带读|报名/.test(question)) return handoverAnswer;

  return unknownAnswer;
}

export function getAnswerCharacterCount(answer: Answer): number {
  return answer.title.length + answer.steps.reduce((total, step) => total + step.length, 0)
    + (answer.followUp?.length ?? 0);
}
