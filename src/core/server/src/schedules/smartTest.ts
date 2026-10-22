// Since 25.04 a SMART test is a cron job: cron logs only `cronjob.run <id>`, and
// the test itself shows up in middlewared's sudo record of the command (#228).
// The match spans both shell and argv forms.
const SMART_TEST = /\bdisk\.smart_test["',\s]+(short|long|conveyance|offline)\b/i;

export const SMART_TEST_PROCESS = 'SMART test';

export function smartTestType(text: string | null | undefined): string | null {
	return (text && SMART_TEST.exec(text)?.[1]?.toUpperCase()) || null;
}
