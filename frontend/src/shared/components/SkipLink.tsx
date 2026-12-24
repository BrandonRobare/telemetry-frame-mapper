/** First stop for the keyboard: moves focus past the header into the page's `main`. */
export function SkipLink() {
  return (
    <a
      href="#main"
      className="fm-skip-link"
      onClick={(event) => {
        // Focus by hand so the address, which holds the tab, stays as it is.
        event.preventDefault()
        document.getElementById('main')?.focus()
      }}
    >
      Skip to content
    </a>
  )
}

export default SkipLink
