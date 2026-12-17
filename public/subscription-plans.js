// Shared by the tool page and server so the selected plan and destination stay aligned.
export const subscriptionPlans = [
  { id: 'free', name: 'Free', group: '个人套餐', checkout: false, path: '/', help: '免费版无需付款。打开 ChatGPT 使用当前账号，已有付费订阅不会自动取消。' },
  { id: 'go', name: 'Go', group: '个人套餐', checkout: true, path: '/?cta_tab=personal#pricing' },
  { id: 'plus', name: 'Plus', group: '个人套餐', checkout: true, path: '/?cta_tab=personal#pricing' },
  ...['100', '200', '500'].map(tier => ({ id: tier, name: `Pro ${tier}`, group: '个人套餐', checkout: true, path: '/?cta_tab=personal&highlight_plan=pro#pricing' })),
  { id: 'business', name: 'Business', group: '团队与机构', checkout: false, path: '/team-sign-up', help: '进入官方团队开通页，设置工作空间、席位与账单周期后付款。此处无需填写卡资料。' },
  { id: 'enterprise', name: 'Enterprise', group: '团队与机构', checkout: false, path: '/contact-sales', help: '企业版需联系销售。登录后打开官方咨询入口，此处无需填写卡资料。' },
  { id: 'edu', name: 'Edu', group: '团队与机构', checkout: false, path: '/contact-sales', help: '教育机构版需联系销售。登录后打开官方咨询入口，此处无需填写卡资料。' },
];

export const findSubscriptionPlan = id => subscriptionPlans.find(plan => plan.id === id);
