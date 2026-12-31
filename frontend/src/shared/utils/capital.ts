/** "quick, 14 photos" as "Quick, 14 photos" */
export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** "Training, 62%" as "training, 62%", for the middle of a sentence. */
export const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1)
