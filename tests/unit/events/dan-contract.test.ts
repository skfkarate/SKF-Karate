import { describe, expect, it } from 'vitest'
import { canonicalDanQualification, DAN_QUALIFICATIONS } from '@/lib/grading/qualifications'
import { validateEventPayload } from '@/lib/server/validation'
import { explicitDanGrade } from '@/lib/certificates/issuance'
import { BELTS } from '@/data/constants/belts'

const event = {name:'Generic Dan Examination',type:'grading',date:'2026-12-16',certificateCategory:'D',qualificationTarget:'Shodan'}
describe('explicit event Dan contract', () => {
  it('keeps five explicit identities separate from the eleven-entry belt registry', () => {
    expect(BELTS).toHaveLength(11)
    expect(DAN_QUALIFICATIONS.map(g=>g.key)).toEqual(['Shodan','Nidan','Sandan','Yondan','Godan'])
    expect(canonicalDanQualification('black-dan-ii')).toBe('Nidan')
    expect(canonicalDanQualification('2nd Dan')).toBe('Nidan')
    expect(canonicalDanQualification('Black Belt')).toBeNull()
    expect(explicitDanGrade('black')).toBeNull()
    expect(explicitDanGrade('black-dan-ii')).toBe('black-dan-ii')
  })
  it('canonicalizes the intended target and result without asserting qualification authority', () => {
    const result=validateEventPayload({...event,qualificationTarget:'1st Dan',results:[{id:'r1',skfId:'SYNTHETIC',athleteName:'Synthetic',result:'pass',beltAwarded:'black-dan-i'}]})
    expect(result.qualificationTarget).toBe('Shodan')
    expect(result.results[0]).toMatchObject({beltAwarded:'Shodan'})
  })
  it('rejects generic or mismatched Dan awards and Dan targets in ordinary Kyu events', () => {
    expect(()=>validateEventPayload({...event,qualificationTarget:'black'})).toThrow()
    expect(()=>validateEventPayload({...event,certificateCategory:'C'})).toThrow()
    expect(()=>validateEventPayload({...event,results:[{id:'r1',result:'pass',beltAwarded:'Nidan'}]})).toThrow()
    expect(()=>validateEventPayload({...event,results:[{id:'r1',result:'pass',beltAwarded:'black'}]})).toThrow()
  })
})

it('binds mixed examination results to each registered target', () => {
  const participants = [
    {skfId:'A', athleteName:'Alpha', qualificationTarget:'1st Dan'},
    {skfId:'B', athleteName:'Bravo', qualificationTarget:'Nidan'},
  ]
  const mixed = {...event, qualificationTarget:null, participants}
  const result = {id:'r', skfId:'B', athleteName:'Bravo', result:'pass',beltAwarded:'Nidan'}
  expect(validateEventPayload({...mixed,results:[result]}).participants[0].qualificationTarget).toBe('Shodan')
  expect(validateEventPayload({...mixed,results:[{...result,result:'absent'}]}).results[0]).toMatchObject({result:'absent',beltAwarded:''})
  expect(()=>validateEventPayload({...mixed,results:[{...result,skfId:'A'}]})).toThrow()
  expect(()=>validateEventPayload({...mixed,participants:[participants[0],participants[0]]})).toThrow()
  expect(()=>validateEventPayload({...mixed,participants:[{...participants[0],qualificationTarget:'Black Belt'}]})).toThrow()
})
