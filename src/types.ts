export interface UnderwritingState {
  consented: boolean
  tcpa_consent_granted: boolean
  consent_timestamp: string
  // RATC-003: set only when the applicant has explicitly confirmed that a
  // licensed professional may review the preliminary summary.
  reviewConfirmed: boolean
  fullName: string
  email: string
  cellPhone: string
  textMessagePreference: 'yes' | 'no' | ''
  dateOfBirth: string
  gender: string
  height: string
  weight: string
  tobaccoNicotineVaping: string
  policyType: 'Term' | 'Whole Life' | 'IUL' | ''
  coverageAmount: string
  hasDiabetes: boolean
  diabetesType: string
  diabetesTreatment: string
  lastA1C: string
  hasCancer: boolean
  cancerType: string
  cancerFreeDuration: string
}

export const initialUnderwritingState: UnderwritingState = {
  consented: false,
  tcpa_consent_granted: false,
  consent_timestamp: '',
  reviewConfirmed: false,
  fullName: '',
  email: '',
  cellPhone: '',
  textMessagePreference: '',
  dateOfBirth: '',
  gender: '',
  height: '',
  weight: '',
  tobaccoNicotineVaping: '',
  policyType: '',
  coverageAmount: '',
  hasDiabetes: false,
  diabetesType: '',
  diabetesTreatment: '',
  lastA1C: '',
  hasCancer: false,
  cancerType: '',
  cancerFreeDuration: '',
}
