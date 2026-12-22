/** 归属：frames（W7）。抽帧策略与帧库上限。 */
export const configModule = 'frames'
export function schema(Schema) {
  return {
    visionFrames: Schema.number().default(2).title('短视频至少截几帧（1-6，长视频按时长自动多截）'),
    shotLibrary: Schema.number().default(120).title('保留的帧文件上限'),
  }
}
