/** "a, b and c" */
export const inWords = (names: string[]) => new Intl.ListFormat('en-GB').format(names)
