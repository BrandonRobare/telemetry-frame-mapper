// level: component; area: platform-ops
import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import PhotoCheck from './PhotoCheck'
import type { QuickReport } from '../../types/api'

afterEach(cleanup)

const report: QuickReport = {
  session_id: 4, total_frames: 75, usable_frames: 71, blurry_frames: 4, safe_to_reconstruct: 'caution',
  recommended_action: 'If the photos look good, try a quick run.', warnings: ['One GPS jump looks wrong, so positions may be off.'],
  gps_completeness_pct: 100, timestamp_completeness_pct: 99.6, blur_pct: 0, exposure_issue_pct: 0,
  estimated_overlap_pct: 89.9, lighting_inconsistent: false, lighting_p10_p90_spread: 41.5,
}

const numbers = () => Object.fromEntries(screen.getAllByRole('term').map((dt) => [dt.textContent, dt.nextElementSibling!.textContent]))

it('says the result, its reasons and the numbers behind it', () => {
  render(<PhotoCheck report={report} coverage={100} />)
  expect(screen.getByText('Check this')).toBeTruthy()
  expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(report.warnings)
  expect(numbers()).toEqual({ GPS: '100%', Overlap: '90%', Coverage: '100%', Time: '100%', Lighting: 'Stable', Blurry: '4 of 75' })
  expect(screen.queryByText(report.recommended_action)).toBeNull()
})

it('leaves out what is not known', () => {
  render(<PhotoCheck report={{ ...report, warnings: [], estimated_overlap_pct: null, lighting_p10_p90_spread: null }} />)
  expect(Object.keys(numbers())).toEqual(['GPS', 'Time', 'Blurry'])
  expect(screen.queryByRole('list')).toBeNull()
})

it('shows zero, changing light and the advice', () => {
  render(<PhotoCheck report={{ ...report, estimated_overlap_pct: 0, lighting_inconsistent: true }} coverage={0} advice />)
  expect(numbers()).toMatchObject({ Overlap: '0%', Coverage: '0%', Lighting: 'Changes' })
  expect(screen.getByText(report.recommended_action)).toBeTruthy()
})
