/** S3 key for one page photo. Every image lives under receipts/ so IAM can scope to that prefix. */
export function imageKey(householdId: string, receiptId: string, page: number): string {
  return `receipts/${householdId}/${receiptId}/${page}.jpg`;
}
